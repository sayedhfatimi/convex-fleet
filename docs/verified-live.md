# Verified live, and what is not yet

This page says what has been checked against real providers, what each adapter's live test proved, and the gaps still to prove.

**Five adapters ran their live tests on 2026-12-10**, against throwaway accounts on Hetzner, AWS, Vultr, Linode and DigitalOcean: [Results](#results) says what passed, what didn't, and what was fixed. All five passed, so all five are **supported, with the capabilities proven live listed per provider**: each provider's results below mark every capability its adapter declares as proven live, unit-tested only or not enabled.

The sixth adapter, GCP, passed its live test on 2026-12-11 in a production-shared project, so it is **supported, with the capabilities proven live listed per provider** too; [its results](#gcp-results-us-central1-a-e2-micro) mark what it proved.

## What is checked today

- **Each adapter's suite** runs on every change against recorded replies, built from the provider's own API reference (its OpenAPI document or documented examples), or, where a reply is undocumented, from field evidence. It checks every request the adapter sends and every reply it parses, error classification, paging and the carrier on every kind.
- **The component's suite** runs the register, reconciliation, failover, materialisation, the booted signal, the sweep, adoption, the catalog and usage end to end in `convex-test`, against an in-memory fake provider that the adapters' interface defines ([Testing](reference/testing.md)).
- **The example app's suite** deploys the example against the fake, and the docs' code samples are type-checked against the real API.

None of that proves a provider behaves as its reference says. The live tests do.

## How a live test runs

Each adapter's live test runs against a real, throwaway account of its provider: it creates, reads, powers and deletes each kind of resource the adapter claims, plants a server carrying a row's token beside an imported `unknown` row (standing in for a lost create reply) and reconciles it, boots a server that calls its booted URL, runs the sweep, and syncs the catalog. Adoption, protection and usage were not run live on 2026-12-10: their suites cover them. **An adapter is supported once it has passed its live test.** Passing doesn't prove every capability: what the test proved, and what it left to the suites, is marked per capability in each provider's results, with the same rows and marks as [Capabilities by provider](providers/README.md#capabilities-by-provider). A capability that fails is fixed, or its declaration is narrowed.

## Gaps still to prove

What the live tests of 2026-12-10 left to the suites, for the next round. It covers every row marked **unit-tested only** in the providers' results below (a declared `no` apart: a live test can't show what a provider lacks), every item of their "Also not proven live" lists, and the fixes written after the run, which are unit-tested with a live retest pending ([Fixed from what the live tests found](#fixed-from-what-the-live-tests-found)).

- **Every provider:**
  - the failover itself (`failover.capacity`, `failover.quota`): no create moved to a region's next candidate live. Capacity matchers were proven live on Vultr, Linode and DigitalOcean only;
  - quota: only GCP's quota refusal was recorded live (the quota matcher). Hetzner's and AWS's quota failover rests on their documentation; `VcpuLimitExceeded` was not reproduced (an 8-vCPU type launched under a synced 5-vCPU quota); DigitalOcean's droplet limit (10) was not provoked;
  - a create elsewhere than its reserved IP's location (`reservedIps.pinsLocation`);
  - the boot script limit (`bootScript.maxBytes`);
  - a reserved IP attach whose reply was lost, recognised on the retry (unit-tested; live retest pending).
- **Hetzner:**
  - capacity (`failover.capacity`): `resource_unavailable` is documented as capacity; `placement_error` is unverified (the create documents it, but not that it means capacity, and it was not seen live);
  - outbound firewall rules (`firewalls.outbound`);
  - the reserved IP and image carriers (`carriers.reservedIp`, `carriers.image`), not checked live;
  - `423 locked` on a delete, retried;
  - `422 resource_in_use` for a firewall still applied;
  - `422 firewall_already_applied` on an attach taken as attached (an attach retried after its reply was lost), from Hetzner's API reference;
  - a server's `ipv6` as its `/64` network;
  - user data only for servers from system images (no capability expresses it);
  - a create naming a primary IP before its last server's delete has released it.
- **AWS:**
  - capacity (`failover.capacity`): `InsufficientInstanceCapacity`, `InsufficientAddressCapacity` and `Unsupported`, from AWS's documentation only;
  - a create from the copied image in its second region (`images.regional`), and a security group and key pair made there: IAM denied creates in eu-west-1;
  - outbound and ICMPv6 rules, and the IPv6 form security groups store (`firewalls.outbound`);
  - deny all outbound, `outbound: []`, the default egress rule revoked (`firewalls.denyAllOutbound`);
  - whether `CreateImage` reboots a running instance (`images.snapshotReboots`);
  - the reserved IP and image carriers (`carriers.reservedIp`, `carriers.image`), not checked live;
  - `ModifyInstanceAttribute` replacing an instance's security groups;
  - tags added after create to Elastic IPs and key pairs, which adoption needs;
  - the `NoSuchResourceException` body and the `GetAWSDefaultServiceQuota` reply;
  - whether a `RunInstances` reply echoes the tags it was given;
  - Canonical's image names for Ubuntu 22.04, and `DescribeImages` paging;
  - the catalog for a key limited to one region (a 0.1.x follow-up: read in the account's region);
  - an Elastic IP listing only a network interface, whose refusal now comes back once the retries run out (unit-tested; live retest pending);
  - an account's `aws.metadata` opt-outs (`tokens: "optional"`, a `hopLimit` above 1): unit-tested only, the tests showing only that the parameters are sent (the defaults were [proven live](#aws-results-eu-central-1-t4gnano) on 2026-12-23);
  - a create with `tokens: "optional"` refused by IMDSv2 enforcement (`UnsupportedOperation`): classed `validation` on the assumption that EC2 answers it with a 400 (the status fallback; AWS documents no status for it), unverified.
- **Vultr:**
  - the stock signal (`stock`) and prices against the pricing page (`prices`: the page refused an automated read);
  - the reserved IP and image carriers (`carriers.reservedIp`, `carriers.image`), not checked live;
  - whether a snapshot reboots (`images.snapshotReboots`, declared no);
  - `reserved_ipv4` at create: proven, but not enabled in 0.1.0;
  - a plan offered only with a private network counted out of stock;
  - firewall group detach, and how firewall rules echo back;
  - the tag filter matching exactly, not by prefix (tags with a colon were accepted and found live, but no case told an exact match from a prefix one);
  - snapshot statuses beyond `pending` and `complete`, and plans' architecture.
- **Linode:**
  - the stock signal (`stock`), and prices in `id-cgk` and `br-gru` against the pricing page;
  - key-set scope (`scope.sshKey`): keys go inline, so there is no key object to scope;
  - outbound firewall rules (`firewalls.outbound`);
  - deny all outbound, `outbound: []`, as an outbound policy of `DROP` with no rules (`firewalls.denyAllOutbound`);
  - the image carrier (`carriers.image`), not checked live; reserved IPs carrying the fleet id (`carriers.reservedIp`: their tags are kept and found, but the adapter doesn't read them yet);
  - a region without `Metadata` taking no boot script, and the region capability names;
  - tag cleanup after a delete (unit-tested only: the live test's token lacked the account scope);
  - a firewall on an account using Linode interfaces, and attaching a firewall after create;
  - a create naming a reserved IP before its last server's delete has released it, and reserved-IP list paging;
  - `X-Filter` boolean forms, labels starting with a digit, and images keeping `cloud_init`.
- **DigitalOcean:**
  - power (`power`): that run's create was refused;
  - snapshots and image transfers (`images.regional`, `images.copy`, `images.snapshotReboots`, `carriers.image`), and a pending snapshot in the listing;
  - the stock signal (`stock`) and the catalog's limits (`quotas`);
  - outbound rules, and the allow-all outbound rules echoed back (`firewalls.outbound`); ICMP rules without ports and `"0"` ports;
  - deny all outbound, `outbound: []`, as a firewall with no outbound rules (`firewalls.denyAllOutbound`);
  - the SSH key carrier (`carriers.sshKey`), not checked live, and a droplet's keys read back;
  - a region without `metadata` taking no boot script;
  - a droplet deleted while its firewall stays: the selector tag is kept (unit-tested only; live, the firewall went first);
  - re-creating a tag that already exists (adoption), and `?tag_name=` for an unknown tag;
  - hourly price rounding beyond the five decimals the pricing page shows;
  - the text of the `422` a locked droplet answers with.
- **GCP:** the rows of [its results](#gcp-results-us-central1-a-e2-micro) marked unit-tested only, and the items of its "Also not proven live" list.
- **The component:**
  - adoption, protection and usage against real billing, never run live;
  - the booted token's absence from a cloud deployment's request logs (the self-hosted backend probe checks the logs it can read);
  - two fleet ids sweeping one account at once.

## Results

The live tests ran on 2026-12-10 from `test/live/` (its driver's header says how), on a Convex deployment of their own, one fleet id (`livetest`), and throwaway accounts: Hetzner hel1, AWS eu-central-1 (with eu-west-1 for image copies), Vultr ewr, Linode gb-lon and DigitalOcean fra1. Every resource was deleted, and each account was listed empty, apart from objects other apps own, which every sweep reported and left alone. The run's evidence, per provider and step, with UTC times, provider ids cut to prefixes and each outcome, is committed as [`test/live/results/2026-12-10.md`](https://github.com/sayedhfatimi/convex-fleet/blob/main/test/live/results/2026-12-10.md); every proven, timing and "observed once" claim on this page rests on it.

### Fixed from what the live tests found

Each fix came with a failing test first, and with the recorded reply as its fixture where there was one ([fixtures](https://github.com/sayedhfatimi/convex-fleet/blob/main/test/fixtures/README.md)). Each says whether it was run live again once written; one that wasn't is unit-tested, with a live retest pending.

- **Request bodies (every provider).** Convex's runtime sends a `Request` object's body chunked, with no `Content-Length`, and EC2's Query API reads such a body as empty, so every AWS call failed. Every request now goes out with its body buffered. Re-verified live: every AWS call after the redeploy, the catalog sync first.
- **Request timeout (every provider).** A Vultr create waited about 5 minutes on a reply that never came. Every request now times out: after 60 s, or 120 s on Linode, the slowest provider (GCP's operation waits, written after the run, take up to 130 s each). A timed-out create is ambiguous: its row goes `unknown` and is found by its token, never `failed`. Unit-tested; live retest pending: no reply hung again.
- **AWS: `pricesComplete`.** A type priced in every location is now `pricesComplete`, as on Linode and Vultr. Written after the run: unit-tested, and backed by the recorded price sample (six eu-central-1 types match AWS's price data); the `pricesComplete: true` result was not synced live again, so a live retest is pending.
- **AWS: a stopping instance.** `stopping` read as `off`, and a snapshot of a stopping instance is refused. Only `stopped` is `off` now. Re-verified live: the retest's snapshot, taken after a power off, made its image.
- **AWS: an Elastic IP rebound after a terminate.** EC2 refuses the new association with `Resource.AlreadyAssociated` for about 25 s after the terminate. The address may already list no holder in that window. While its holder is shutting down, terminated or not yet listed, the refusal is busy and the attach is retried; a live holder's refusal stands. Re-verified live after both fixes: one Elastic IP bound to three servers in turn. An address listing only a network interface, and one already on the instance asked for, were written after the run: unit-tested; live retest pending.
- **DigitalOcean: a reserved IP deleted while its droplet is destroyed.** The unassign ran, the DELETE answered 204, and the IP stayed, while its row went `deleted`. The delete now waits for the unassign to finish, and reads the IP after the DELETE: still listed is busy, and the delete is retried. Run live once after the fix, through the adapter alone: it released the held IP, and its read after the DELETE answered busy while the IP was still listed. Through the component (`deleteStuck` and its recheck): unit-tested; live retest pending.
- **DigitalOcean: leftover tags.** Every create left its own tags behind. A deleted droplet's or image's token tag, and a deleted firewall's selector tag, are now removed, but only once DigitalOcean reports nothing carries them. A droplet's delete never removes its firewalls' selector tags: a firewall isn't counted as a tagged resource, so its tag reads empty while the firewall still exists, and only the firewall's own delete removes it. The fleet tag is never removed. Re-verified live: a droplet's delete removed its token tag and kept the fleet tag. The selector-tag rule was written after the run: unit-tested; live retest pending. Known limit: a firewall deleted while droplets still carry its selector tag leaves the tag on them, and once they are gone it stays behind, empty, since no delete owns it any more.
- **DigitalOcean: "subnet status is not available".** A region's first droplet on a new account was refused with this, and the same create worked minutes later. It is `transient` now, so the row goes `unknown`, not `failed`. Unit-tested; live retest pending: the refusal was not seen again.
- **Linode: leftover tags.** Every create left its tags behind as account objects. A delete now removes its resource's token tag once nothing carries it, keeps (with a warning) one still listing an object, and never removes the fleet tag. Unit-tested only: the live test's token lacked the account scope, so tags couldn't be read or deleted live.
- **Linode: "Linode busy."** A shutdown sent just after a reboot is answered 400 "Linode busy." for about 50 s. It is busy now, and power calls are retried. Re-verified live after the fix: an off went through about 50 s of "Linode busy.".
- **Vultr: a reserved IP still held after its server's delete.** Vultr answers 400 "IP is already attached to a server" (from the attach) or "Floating IPv4 address is already attached to another server" (from a create) for 30 to 124 s. Both are busy now, and the attach is retried. Re-verified live after both fixes: one reserved IP bound to three servers in turn.
- **Capacity refusals (Vultr, Linode, DigitalOcean).** Each live test recorded one capacity refusal, and capacity now fails over on all three (see Failover matchers below). The refusals are live recordings; the failover on them is unit-tested, with a live retest pending.

### The component, live

- **Proven: the booted URL.** Real servers on each of the five providers tested ran their boot scripts and called the booted URL; their rows moved to `booted`. The URL carries no token, and the handler refuses a query string. The deployment's request logs could not be read back through the CLI to check this a second way.
- **Proven: reconciliation by token.** On each of the five providers tested, a server was made at the provider with a row's token, and that row was left `unknown`: an imported row stood in for a create whose reply was lost. The next `tick` found the server by its token, moved the row to `created` with its provider id and catalog cost, and `fleet.delete` deleted it. A create job that really hung (Vultr) left its row `unknown`, with no server found for its token; such a row goes `failed` after the 1-hour grace, which this run did not wait for.
- **Proven: the sweep keeps to its own fleet.**
  - On each of the five providers tested, a dry run marked the planted orphans `wouldDelete` and reported another fleet id's firewall as `otherFleet`.
  - The live run deleted only the orphans.
  - Objects other apps own in the shared accounts (a firewall and a key on Vultr, a firewall on Linode, an SSH key on DigitalOcean) were reported `unlabelled` and kept their ids.
  - On Linode, an expired server (`expiresAt` 5 minutes) was marked `wouldDelete` by the dry run, deleted by the live run at 20:13:55, and its GET answered 404 1 s later.
- **Found: expiry is no backstop without a sweep.** `expiresAt` acts only when a sweep runs; this deployment ran none on a schedule, so every resource was deleted explicitly. `createReservedIp` and `snapshot` take no `expiresAt`.
- **Not proven:** adoption, protection and usage were not run live.

### Per provider

Each provider's table has a row for every capability its adapter declares (the rows of the [capability matrix](providers/README.md#the-capability-matrix)), then rows for behaviours worth knowing, each marked:

- **proven live**: this run exercised it against the real provider, and it held;
- **unit-tested only**: the adapter's or the component's suite covers it, against recorded or documented replies, but this run didn't prove it;
- **not enabled**: proven live, but switched off in 0.1.0.

The failover rows show the adapter's flags: `yes` fails over on that class, `no` doesn't. Each is marked apart from its matcher. The hop to a region's next candidate never ran live on any provider, so every failover row is unit-tested only. The matcher rows say whether a refusal of that class was recorded live and classed (capacity on Vultr, Linode and DigitalOcean) or rests on the provider's documentation (Hetzner, AWS, GCP's capacity); the one quota refusal recorded live is GCP's ([Failover matchers](#failover-matchers)).

#### Hetzner results (hel1, cpx02)

| Capability                                         | Declared   | Status           | Evidence                                                                                                   |
| -------------------------------------------------- | ---------- | ---------------- | ---------------------------------------------------------------------------------------------------------- |
| `reservedIps.attach`                               | `atCreate` | proven live      | a primary IP bound at create, kept through its server's delete, and bound again                            |
| `reservedIps.pinsLocation`                         | yes        | unit-tested only | the live creates named the IP's own location; a create elsewhere was not tried                             |
| `scope.firewall`                                   | `account`  | proven live      | the firewall made on first need in the project                                                             |
| `scope.sshKey`                                     | `account`  | proven live      | the key set made on first need in the project                                                              |
| `firewalls.attach`                                 | `atCreate` | proven live      | the firewall named in the create                                                                           |
| `firewalls.outbound`                               | yes        | unit-tested only | the live firewall declared no outbound rules                                                               |
| `firewalls.denyAllOutbound`                        | no         | unit-tested only | declared no: with no outbound rules a Hetzner firewall allows all outbound                                 |
| `sshKeys`                                          | `object`   | proven live      | the key made as an object and named in the create                                                          |
| `images.regional`                                  | no         | unit-tested only | no create from the snapshot was made                                                                       |
| `images.copy`                                      | no         | unit-tested only | declared no: nothing to copy                                                                               |
| `images.snapshotReboots`                           | no         | unit-tested only | the snapshot was taken while the server was off                                                            |
| `power`                                            | yes        | proven live      | reboot, off and on, each confirmed in Hetzner's actions                                                    |
| `stock`                                            | yes        | proven live      | the catalog read `cpx02` available in hel1 and `cx23` unavailable in fsn1, hel1 and nbg1                   |
| `quotas`                                           | no         | unit-tested only | declared no: Hetzner has no limits API                                                                     |
| `prices`                                           | `complete` | proven live      | `cpx02` hel1 matches the price page; two syncs kept one precision                                          |
| `bootScript.encoding`                              | `plain`    | proven live      | the boot script ran                                                                                        |
| `bootScript.maxBytes`                              | 32768      | unit-tested only | the 32 KiB limit was not tried                                                                             |
| `bootScript.gate`                                  | `none`     | proven live      | a boot script ran with no location check                                                                   |
| `carriers.server`                                  | `labels`   | proven live      | carried the fleet id and token, which the sweep and reconciliation read                                    |
| `carriers.reservedIp`                              | `labels`   | unit-tested only | not checked live                                                                                           |
| `carriers.firewall`                                | `labels`   | proven live      | carried the fleet id; the sweep told this fleet's firewall from another's                                  |
| `carriers.sshKey`                                  | `labels`   | proven live      | carried the fleet id                                                                                       |
| `carriers.image`                                   | `labels`   | unit-tested only | not checked live                                                                                           |
| `failover.capacity`                                | yes        | unit-tested only | the hop to a region's next candidate never ran live; the matchers are documented, not seen live            |
| `failover.quota`                                   | yes        | unit-tested only | the hop to a region's next candidate never ran live                                                        |
| The capacity matcher                               |            | unit-tested only | `resource_unavailable`, from Hetzner's documentation, and `placement_error`, unverified; neither seen live |
| The quota matcher                                  |            | unit-tested only | `resource_limit_exceeded`, from Hetzner's documentation; not seen live                                     |
| A snapshot taken while off, then deleted           |            | proven live      | `available` within 20 s                                                                                    |
| A `udp` rule with no ports stored as `1-65535`     |            | proven live      | read back with a GET                                                                                       |
| The architecture resolved from the image name      |            | proven live      | the create resolved it                                                                                     |
| A second key with the same public key refused      |            | proven live      | Hetzner refused it                                                                                         |
| `423 locked` on a delete retried                   |            | unit-tested only | no `423` was seen                                                                                          |
| `422 resource_in_use` for a firewall still applied |            | unit-tested only | not provoked                                                                                               |
| `422 firewall_already_applied` taken as attached   |            | unit-tested only | from Hetzner's API reference (Apply to Resources); not provoked live                                       |
| A server's `ipv6` as its `/64` network             |            | unit-tested only | not checked                                                                                                |
| The booted URL called by a real server             |            | proven live      | the boot script ran and the row moved to `booted`                                                          |
| A lost create reply reconciled by token            |            | proven live      | an `unknown` row found its server by token on the next `tick`, then was deleted                            |
| The sweep keeps to its own fleet                   |            | proven live      | planted orphans deleted; another fleet's firewall and other apps' objects only reported                    |
| Adoption                                           |            | unit-tested only | never run live                                                                                             |
| Protection                                         |            | unit-tested only | never run live                                                                                             |
| Usage against real billing                         |            | unit-tested only | never run live                                                                                             |

Also not proven live:

- user data running only for servers from system images (no capability expresses it);
- a create naming a primary IP before its last server's delete has released it.

Found:

- The reserved-IP listing includes every server's automatic primary IPs, which have no labels. Up to 0.3.1 the sweep reported them `unlabelled` while their server lived; it now leaves out an unlabelled IP attached to a server a live row of the same account registers ([The sweep](the-sweep.md#what-it-only-reports)). Not yet run live.

#### AWS results (eu-central-1, t4g.nano)

| Capability                                               | Declared     | Status           | Evidence                                                                                                                                                                                                                |
| -------------------------------------------------------- | ------------ | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reservedIps.attach`                                     | `afterReady` | proven live      | an Elastic IP associated once the instance left `pending`, kept through a terminate, and associated again through the 22–27 s release lag                                                                               |
| `reservedIps.pinsLocation`                               | yes          | unit-tested only | the live creates named the IP's own region; a create elsewhere was not tried                                                                                                                                            |
| `scope.firewall`                                         | `location`   | proven live      | the security group made on first need in eu-central-1, the create's region                                                                                                                                              |
| `scope.sshKey`                                           | `location`   | proven live      | the key pair made on first need in eu-central-1, the create's region                                                                                                                                                    |
| `firewalls.attach`                                       | `atCreate`   | proven live      | the security group named in the create                                                                                                                                                                                  |
| `firewalls.outbound`                                     | yes          | unit-tested only | outbound and ICMPv6 rules were not exercised                                                                                                                                                                            |
| `firewalls.denyAllOutbound`                              | yes          | unit-tested only | no live firewall declared `outbound: []`                                                                                                                                                                                |
| `sshKeys`                                                | `object`     | proven live      | the key pair made as an object and named in the create                                                                                                                                                                  |
| `images.regional`                                        | yes          | unit-tested only | a create from the copied image in its second region (eu-west-1) was denied by IAM, so it is unit-tested only                                                                                                            |
| `images.copy`                                            | `newObject`  | proven live      | `CopyImage` to eu-west-1 made a new row grouped with the original                                                                                                                                                       |
| `images.snapshotReboots`                                 | yes          | unit-tested only | `CreateImage` ran on a stopped instance, so a reboot couldn't show                                                                                                                                                      |
| `power`                                                  | yes          | proven live      | off and on (20 s and 19 s)                                                                                                                                                                                              |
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
| `failover.capacity`                                      | yes          | unit-tested only | the hop to a region's next candidate never ran live; the matchers are documented, not seen live                                                                                                                         |
| `failover.quota`                                         | yes          | unit-tested only | the hop to a region's next candidate never ran live                                                                                                                                                                     |
| The capacity matcher                                     |              | unit-tested only | `InsufficientInstanceCapacity`, `InsufficientAddressCapacity` and `Unsupported`, from AWS's documentation; none seen live                                                                                               |
| The quota matcher                                        |              | unit-tested only | `VcpuLimitExceeded`, `InstanceLimitExceeded`, `AddressLimitExceeded` and `SecurityGroupLimitExceeded`, from AWS's documentation; `VcpuLimitExceeded` not reproduced (a t3.2xlarge launched under a synced 5-vCPU quota) |
| A security group and key pair made in a second region    |              | unit-tested only | creates in eu-west-1 were denied by IAM                                                                                                                                                                                 |
| `CreateImage`, then `DeregisterImage` with its snapshots |              | proven live      | no AMI and no EBS snapshot left in either region                                                                                                                                                                        |
| The catalog sync, with its us-east-1 reads allowed       |              | proven live      | `DescribeRegions` and `DescribeInstanceTypes` read in us-east-1, then offerings and the Price List                                                                                                                      |
| The booted URL called by a real server                   |              | proven live      | the boot script ran and the row moved to `booted`                                                                                                                                                                       |
| The instance metadata defaults (0.7.0)                   |              | proven live      | 2026-12-23, an account with no `aws` field: `HttpTokens: required`, hop limit 1, `HttpEndpoint: enabled` on the instance, over the image's `ImdsSupport: v2.0`                                                          |
| The boot script under them                               |              | proven live      | 2026-12-23: cloud-init on Ubuntu 24.04 (arm64) read its user data under IMDSv2 at hop limit 1, and the row reached `booted` 22 s after the create                                                                       |
| A lost create reply reconciled by token                  |              | proven live      | an `unknown` row found its server by token on the next `tick`, then was deleted                                                                                                                                         |
| The sweep keeps to its own fleet                         |              | proven live      | planted orphans deleted; another fleet's firewall and other apps' objects only reported                                                                                                                                 |
| Adoption                                                 |              | unit-tested only | never run live                                                                                                                                                                                                          |
| Protection                                               |              | unit-tested only | never run live                                                                                                                                                                                                          |
| Usage against real billing                               |              | unit-tested only | never run live                                                                                                                                                                                                          |

The two instance metadata rows ran on 2026-12-23, on the same deployment and AWS account, with a throwaway IAM user limited to eu-central-1; their evidence is [`test/live/results/2026-12-23-aws-0.7.0.md`](https://github.com/sayedhfatimi/convex-fleet/blob/main/test/live/results/2026-12-23-aws-0.7.0.md).

Also not proven live:

- the catalog for a key limited to one region (see Found);
- ICMPv6 rules, and the IPv6 form security groups store;
- `ModifyInstanceAttribute` replacing an instance's security groups;
- tags added after create to Elastic IPs and key pairs, which adoption needs.

Found:

- The catalog reads `DescribeRegions` and `DescribeInstanceTypes` in us-east-1, so a key limited to one region can't sync it. A follow-up for 0.1.x: read them in the account's declared region.
- AccessDenied messages carry the account id and an authorization URL; these end up in a row's failure text.

#### Vultr results (ewr, vc2-1c-1gb)

| Capability                                                      | Declared      | Status           | Evidence                                                                                                                                            |
| --------------------------------------------------------------- | ------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reservedIps.attach`                                            | `afterReady`  | proven live      | attached once the instance was ready, kept through a delete, and attached again through the 30–124 s release lag                                    |
| `reservedIps.pinsLocation`                                      | yes           | unit-tested only | the live creates named the IP's own location; a create elsewhere was not tried                                                                      |
| `scope.firewall`                                                | `account`     | proven live      | the firewall group made on first need in the account                                                                                                |
| `scope.sshKey`                                                  | `account`     | proven live      | the key made on first need in the account                                                                                                           |
| `firewalls.attach`                                              | `atCreate`    | proven live      | the firewall group named in the create                                                                                                              |
| `firewalls.outbound`                                            | no            | unit-tested only | declared no: firewall groups take no outbound rules                                                                                                 |
| `firewalls.denyAllOutbound`                                     | no            | unit-tested only | declared no: firewall groups take no outbound rules                                                                                                 |
| `sshKeys`                                                       | `object`      | proven live      | the key made as an object and named in the create                                                                                                   |
| `images.regional`                                               | no            | unit-tested only | declared no: snapshots are account-wide                                                                                                             |
| `images.copy`                                                   | no            | unit-tested only | declared no: snapshots have no copy                                                                                                                 |
| `images.snapshotReboots`                                        | no            | unit-tested only | declared no; whether a snapshot reboots the instance was not observed                                                                               |
| `power`                                                         | yes           | proven live      | reboot, off and on accepted                                                                                                                         |
| `stock`                                                         | yes           | unit-tested only | the catalog synced live (33 locations, 122 plans), but its stock signal was not checked                                                             |
| `quotas`                                                        | no            | unit-tested only | declared no: Vultr has no limits API                                                                                                                |
| `prices`                                                        | `complete`    | unit-tested only | the catalog synced prices live, but vultr.com refused an automated read, so none was checked                                                        |
| `bootScript.encoding`                                           | `base64`      | proven live      | the boot script ran                                                                                                                                 |
| `bootScript.maxBytes`                                           | 65536         | unit-tested only | the 64 KiB limit was not tried                                                                                                                      |
| `bootScript.gate`                                               | `none`        | proven live      | a boot script ran with no location check                                                                                                            |
| `carriers.server`                                               | `tags`        | proven live      | carried the fleet id and token, which the sweep and reconciliation read                                                                             |
| `carriers.reservedIp`                                           | `name`        | unit-tested only | not checked live                                                                                                                                    |
| `carriers.firewall`                                             | `description` | proven live      | the sweep told this fleet's firewall group from another's                                                                                           |
| `carriers.sshKey`                                               | `name`        | proven live      | carried the fleet id                                                                                                                                |
| `carriers.image`                                                | `description` | unit-tested only | not checked live                                                                                                                                    |
| `failover.capacity`                                             | yes           | unit-tested only | the hop to a region's next candidate never ran live; the matcher was proven live (below)                                                            |
| `failover.quota`                                                | no            | unit-tested only | no quota refusal recorded, so none fails over                                                                                                       |
| The capacity matcher                                            |               | proven live      | 400 "Cannot add instance plan is not available in the selected region", recorded and classed capacity (`vultr/createInstance.planUnavailable.json`) |
| The quota matcher                                               |               | unit-tested only | none: no quota refusal was recorded                                                                                                                 |
| `reserved_ipv4` at create                                       |               | not enabled      | binds once the IP is free; `reservedIps.attach` stays `afterReady` in 0.1.0                                                                         |
| A delete while provisioning                                     |               | proven live      | 409 "Server is currently locked" for about 35 s, then accepted                                                                                      |
| A snapshot, then deleted                                        |               | proven live      | `available` in about 3.5 minutes                                                                                                                    |
| A plan offered only with a private network counted out of stock |               | unit-tested only | not seen live                                                                                                                                       |
| The booted URL called by a real server                          |               | proven live      | the boot script ran and the row moved to `booted`                                                                                                   |
| A lost create reply reconciled by token                         |               | proven live      | an `unknown` row found its server by token on the next `tick`, then was deleted                                                                     |
| The sweep keeps to its own fleet                                |               | proven live      | planted orphans deleted; another fleet's firewall and other apps' objects only reported                                                             |
| Adoption                                                        |               | unit-tested only | never run live                                                                                                                                      |
| Protection                                                      |               | unit-tested only | never run live                                                                                                                                      |
| Usage against real billing                                      |               | unit-tested only | never run live                                                                                                                                      |

Also not proven live:

- firewall group detach;
- how firewall rules are echoed back;
- the tag filter matching exactly rather than by prefix.

Found:

- **Ubuntu 24.04 needs a plan with at least 1 GB of memory.** `vc2-1c-0.5gb` is refused with "requires a plan with at least 1000 MB memory". The catalog can't know an image's minimum, so only the create says so.

#### Linode results (gb-lon, g6-nanode-1)

| Capability                                       | Declared             | Status           | Evidence                                                                                                                                                                         |
| ------------------------------------------------ | -------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reservedIps.attach`                             | `atCreate`           | proven live      | made with its tags, attached at create, kept through a delete, and attached again                                                                                                |
| `reservedIps.pinsLocation`                       | yes                  | unit-tested only | the live creates named the IP's own region; a create elsewhere was not tried                                                                                                     |
| `scope.firewall`                                 | `account`            | proven live      | the firewall made on first need in the account                                                                                                                                   |
| `scope.sshKey`                                   | `account`            | unit-tested only | keys go inline, so a key set makes no object to scope                                                                                                                            |
| `firewalls.attach`                               | `atCreate`           | proven live      | the firewall named in the create                                                                                                                                                 |
| `firewalls.outbound`                             | yes                  | unit-tested only | the live firewall declared no outbound rules                                                                                                                                     |
| `firewalls.denyAllOutbound`                      | yes                  | unit-tested only | no live firewall declared `outbound: []`                                                                                                                                         |
| `sshKeys`                                        | `inline`             | proven live      | keys sent inline in the create                                                                                                                                                   |
| `images.regional`                                | no                   | unit-tested only | declared no; no create from the image was made                                                                                                                                   |
| `images.copy`                                    | no                   | unit-tested only | declared no: images have no copy                                                                                                                                                 |
| `images.snapshotReboots`                         | no                   | unit-tested only | declared no; not observed                                                                                                                                                        |
| `power`                                          | yes                  | proven live      | reboot, off and on; off retried through about 50 s of "Linode busy."                                                                                                             |
| `stock`                                          | yes                  | unit-tested only | the catalog synced live (33 regions, 69 types), but its stock signal was not checked                                                                                             |
| `quotas`                                         | no                   | unit-tested only | declared no: Linode has no limits API                                                                                                                                            |
| `prices`                                         | `complete`           | proven live      | three types in 31 regions match akamai.com; `id-cgk` and `br-gru` prices unchecked                                                                                               |
| `bootScript.encoding`                            | `base64`             | proven live      | the boot script ran                                                                                                                                                              |
| `bootScript.maxBytes`                            | 49149                | unit-tested only | the limit (65,535 bytes once encoded) was not tried                                                                                                                              |
| `bootScript.gate`                                | `locationCapability` | proven live      | a boot script ran in gb-lon, which has `Metadata`                                                                                                                                |
| `carriers.server`                                | `tags`               | proven live      | carried the fleet id and token, which the sweep and reconciliation read                                                                                                          |
| `carriers.reservedIp`                            | `none`               | not enabled      | reserved IPs kept their tags and the tag filter found one live, but the adapter doesn't read them: the sweep only reports reserved IPs                                           |
| `carriers.firewall`                              | `tags`               | proven live      | the sweep told this fleet's firewall from another's                                                                                                                              |
| `carriers.sshKey`                                | `none`               | proven live      | keys go inline, so there is no key object to carry it                                                                                                                            |
| `carriers.image`                                 | `tags`               | unit-tested only | not checked live                                                                                                                                                                 |
| `failover.capacity`                              | yes                  | unit-tested only | the hop to a region's next candidate never ran live; the matcher was proven live (below)                                                                                         |
| `failover.quota`                                 | no                   | unit-tested only | no quota refusal recorded, so none fails over                                                                                                                                    |
| The capacity matcher                             |                      | proven live      | 400 "Resource creation in this region is currently restricted. Please select another region.", recorded and classed capacity (`linode/postLinodeInstance.regionRestricted.json`) |
| The quota matcher                                |                      | unit-tested only | none: no quota refusal was recorded                                                                                                                                              |
| A region without `Metadata` takes no boot script |                      | unit-tested only | not tried live                                                                                                                                                                   |
| An image, then deleted                           |                      | proven live      | `available` in about 5.5 minutes                                                                                                                                                 |
| A delete while provisioning                      |                      | proven live      | gone in 1 s                                                                                                                                                                      |
| A 5-minute `expiresAt` swept                     |                      | proven live      | marked by the dry run, deleted by the live run, with no `deleteStuck`                                                                                                            |
| Tag cleanup after a delete                       |                      | unit-tested only | the live token lacked the account scope, so its token tags stayed behind, empty                                                                                                  |
| The booted URL called by a real server           |                      | proven live      | the boot script ran and the row moved to `booted`                                                                                                                                |
| A lost create reply reconciled by token          |                      | proven live      | an `unknown` row found its server by token on the next `tick`, then was deleted                                                                                                  |
| The sweep keeps to its own fleet                 |                      | proven live      | planted orphans deleted; another fleet's firewall and other apps' objects only reported                                                                                          |
| Adoption                                         |                      | unit-tested only | never run live                                                                                                                                                                   |
| Protection                                       |                      | unit-tested only | never run live                                                                                                                                                                   |
| Usage against real billing                       |                      | unit-tested only | never run live                                                                                                                                                                   |

Also not proven live:

- a firewall on an account using Linode interfaces;
- attaching a firewall after create;
- a create naming a reserved IP before its last server's delete has released it;
- reserved-IP list paging.

Found:

- **Tags are account objects on Linode.** A delete removes its resource's token tag once nothing carries it (unit-tested only: the live token lacked the scope); the fleet tag is never deleted, since a create could take it up between the check and the delete (an operator may remove an empty one by hand). A token without the account scope can't read or delete tags, so a deleted resource's token tag stays behind, empty. Give the token that scope, or have an operator remove empty `convex-fleet-token:` tags.

#### DigitalOcean results (fra1, s-1vcpu-512mb-10gb)

| Capability                                            | Declared             | Status           | Evidence                                                                                                                                              |
| ----------------------------------------------------- | -------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reservedIps.attach`                                  | `afterReady`         | proven live      | attached once the droplet left `new`, kept through a delete, and attached again                                                                       |
| `reservedIps.pinsLocation`                            | yes                  | unit-tested only | the live creates named the IP's own region; a create elsewhere was not tried                                                                          |
| `scope.firewall`                                      | `account`            | proven live      | the firewall made on first need in the account                                                                                                        |
| `scope.sshKey`                                        | `account`            | proven live      | the key made on first need in the account                                                                                                             |
| `firewalls.attach`                                    | `selectorTag`        | proven live      | the firewall applied through its selector tag                                                                                                         |
| `firewalls.outbound`                                  | yes                  | unit-tested only | the allow-all outbound rules sent for a firewall that declares none were not read back                                                                |
| `firewalls.denyAllOutbound`                           | yes                  | unit-tested only | no live firewall declared `outbound: []`                                                                                                              |
| `sshKeys`                                             | `object`             | proven live      | the key made as an object and named in the create                                                                                                     |
| `images.regional`                                     | yes                  | unit-tested only | snapshots were not run live: that run's create was refused ("subnet status is not available")                                                         |
| `images.copy`                                         | `sameObject`         | unit-tested only | image transfers were not run live                                                                                                                     |
| `images.snapshotReboots`                              | no                   | unit-tested only | snapshots were not run live                                                                                                                           |
| `power`                                               | yes                  | unit-tested only | power was not run live: that run's create was refused                                                                                                 |
| `stock`                                               | yes                  | unit-tested only | the catalog synced live (18 regions, 72 sizes), but its stock signal was not checked                                                                  |
| `quotas`                                              | yes                  | unit-tested only | the catalog synced live, but its limits were not checked; the droplet limit (10) was read directly                                                    |
| `prices`                                              | `complete`           | proven live      | three sizes in 11 regions match digitalocean.com, to the five decimals it shows                                                                       |
| `bootScript.encoding`                                 | `plain`              | proven live      | the boot script ran                                                                                                                                   |
| `bootScript.maxBytes`                                 | 65536                | unit-tested only | the 64 KiB limit was not tried                                                                                                                        |
| `bootScript.gate`                                     | `locationCapability` | proven live      | a boot script ran in fra1, which has `metadata`                                                                                                       |
| `carriers.server`                                     | `tags`               | proven live      | carried the fleet id and token, which the sweep and reconciliation read                                                                               |
| `carriers.reservedIp`                                 | `none`               | unit-tested only | reserved IPs have nowhere to carry the fleet id; the sweep only reports them                                                                          |
| `carriers.firewall`                                   | `name`               | proven live      | the sweep told this fleet's firewall from another's                                                                                                   |
| `carriers.sshKey`                                     | `name`               | unit-tested only | not checked live                                                                                                                                      |
| `carriers.image`                                      | `name`               | unit-tested only | snapshots were not run live                                                                                                                           |
| `failover.capacity`                                   | yes                  | unit-tested only | the hop to a region's next candidate never ran live; the matcher was proven live (below)                                                              |
| `failover.quota`                                      | no                   | unit-tested only | the droplet-limit refusal was not provoked, so none fails over                                                                                        |
| The capacity matcher                                  |                      | proven live      | 422 `unprocessable_entity` "Size is not available in this region.", recorded and classed capacity (`digitalocean/createDroplet.sizeUnavailable.json`) |
| The quota matcher                                     |                      | unit-tested only | none: the droplet-limit refusal was not provoked                                                                                                      |
| A region without `metadata` takes no boot script      |                      | unit-tested only | not tried live                                                                                                                                        |
| A delete while provisioning                           |                      | proven live      | accepted at once                                                                                                                                      |
| Tag cleanup after a delete                            |                      | proven live      | the token tag goes, and the fleet tag stays                                                                                                           |
| A droplet's delete keeps its firewalls' selector tags |                      | unit-tested only | live, the firewall was deleted first                                                                                                                  |
| The booted URL called by a real server                |                      | proven live      | the boot script ran and the row moved to `booted`                                                                                                     |
| A lost create reply reconciled by token               |                      | proven live      | an `unknown` row found its server by token on the next `tick`, then was deleted                                                                       |
| The sweep keeps to its own fleet                      |                      | proven live      | planted orphans deleted; another fleet's firewall and other apps' objects only reported                                                               |
| Adoption                                              |                      | unit-tested only | never run live                                                                                                                                        |
| Protection                                            |                      | unit-tested only | never run live                                                                                                                                        |
| Usage against real billing                            |                      | unit-tested only | never run live                                                                                                                                        |

Also not proven live:

- a droplet's keys read back: the API lists none;
- re-creating a tag that already exists, which adoption does;
- the text of the `422` a locked droplet answers with.

Observed once, cause unclear:

- **A reserved IP held for about 35 minutes.** After its droplet was destroyed, every unassign errored, and every DELETE was refused 422 or answered 204 without effect, until DigitalOcean released it 34m39s after the destroy. In the same window DigitalOcean's API misbehaved elsewhere too, so this is likely a transient on DigitalOcean's side. With the fix (unit-tested; live retest pending through the component), such a delete stays `deleting` (busy, then `deleteStuck` and a retry every 15 minutes) until the IP is gone, and the row never says `deleted` over a live IP.
- **A key still listed about 70 s after its delete.** GET by fingerprint already answered 404, while GET by id and the key listing still showed it. A repeat delete was gone everywhere within 5 s.

#### GCP results (us-central1-a, e2-micro)

| Capability                                           | Declared      | Status           | Evidence                                                                                                                                                                                                                                   |
| ---------------------------------------------------- | ------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `reservedIps.attach`                                 | `atCreate`    | proven live      | bound in the instance insert to two servers in turn (re-run 18:50–18:56 UTC after the delete fix below)                                                                                                                                    |
| `reservedIps.pinsLocation`                           | yes           | unit-tested only | since 0.3.0 the pin is the IP's region: live, an IP made in us-central1-a was bound by a create in us-central1-b; a create in another region, pinned out, was not tried                                                                    |
| `scope.firewall`                                     | `account`     | proven live      | each declared firewall made once in the project, on first need                                                                                                                                                                             |
| `scope.sshKey`                                       | `account`     | unit-tested only | keys go inline, so a key set makes no object to scope                                                                                                                                                                                      |
| `firewalls.attach`                                   | `selectorTag` | proven live      | servers carried each group's selector network tag, and the groups applied to them                                                                                                                                                          |
| `firewalls.outbound`                                 | yes           | proven live      | `cflt-gcpfw`'s allow-all egress rules read back and matched the declaration                                                                                                                                                                |
| `firewalls.denyAllOutbound`                          | yes           | proven live      | a server behind `outbound: []` never called its booted URL in 5 minutes; its deny-all egress rules matched the declaration                                                                                                                 |
| `sshKeys`                                            | `inline`      | proven live      | keys sent inline (metadata `ssh-keys`) in the create                                                                                                                                                                                       |
| `images.regional`                                    | no            | unit-tested only | images are global: nothing to pin, which a live test can't show                                                                                                                                                                            |
| `images.copy`                                        | no            | unit-tested only | GCP's images need no copy                                                                                                                                                                                                                  |
| `images.snapshotReboots`                             | no            | unit-tested only | a running server was imaged (`forceCreate`), but whether it rebooted was not read                                                                                                                                                          |
| `power`                                              | yes           | proven live      | reboot, off (observed off within 1 s) and on (observed running)                                                                                                                                                                            |
| `stock`                                              | no            | unit-tested only | GCP has no stock signal; the catalog says `null`                                                                                                                                                                                           |
| `quotas`                                             | yes           | proven live      | the project's quota rows synced and shown to the region's candidates (`CPUS_ALL_REGIONS` 32, `FIREWALLS` 100, …)                                                                                                                           |
| `prices`                                             | `bestEffort`  | proven live      | synced live: 373 of 620 types priced; `n2-standard-2` 0.097118/h in us-central1 and 0.106916/h in europe-west4, both exact matches with Google's pricing page (checked by the orchestrator, 2026-12-11)                                    |
| `bootScript.encoding`                                | `plain`       | proven live      | a shell `startup-script` ran and called the booted URL                                                                                                                                                                                     |
| `bootScript.maxBytes`                                | 262144        | unit-tested only | the 256 KB limit was not tried                                                                                                                                                                                                             |
| `bootScript.gate`                                    | `none`        | proven live      | boot scripts ran in us-central1-a, with no gate                                                                                                                                                                                            |
| `carriers.server`                                    | `labels`      | proven live      | the labels carried the fleet id and token, which reconciliation and the sweep read                                                                                                                                                         |
| `carriers.reservedIp`                                | `name`        | proven live      | the address's name ended in the carrier, which its delete checked                                                                                                                                                                          |
| `carriers.firewall`                                  | `description` | proven live      | every rule's description ended in the carrier; the sweep told this fleet's group from another's                                                                                                                                            |
| `carriers.sshKey`                                    | `none`        | proven live      | keys go inline, so there is no key object to carry it                                                                                                                                                                                      |
| `carriers.image`                                     | `labels`      | proven live      | the image's labels carried the fleet id and token, which its delete checked (the recording run showed labels stick at insert)                                                                                                              |
| `failover.capacity`                                  | yes           | unit-tested only | the hop to a region's next candidate never ran live; the matcher rests on Google's documentation                                                                                                                                           |
| `failover.quota`                                     | yes           | unit-tested only | the hop never ran live; the matcher was proven live (below)                                                                                                                                                                                |
| The capacity matcher                                 |               | unit-tested only | no capacity refusal was seen; the codes are Google's documented ones                                                                                                                                                                       |
| The quota matcher                                    |               | proven live      | 403 `QUOTA_EXCEEDED` "Quota 'CPUS_ALL_REGIONS' exceeded.  Limit: 32.0 globally." for an `n2-standard-32` past the headroom, classed quota                                                                                                  |
| A firewall's rule group matches its declaration      |               | proven live      | both groups read back rule by rule against `rulesFor`: 7 rules and 5, no differences                                                                                                                                                       |
| The `default` network's allows overridden            |               | proven live      | from outside (0.3.0 run): port 22 of a server behind `cflt-gcpfw` timed out (TCP and `ssh`) while its port 80 answered 200; a control with no fleet firewall took port 22 through `default-allow-ssh` and dropped port 80                  |
| A running server imaged                              |               | proven live      | an image of the running server, `READY` in 2.5 minutes, and a server made from it booted                                                                                                                                                   |
| A server's delete frees its reserved IP              |               | proven live      | after the fix (the delete waits on its operation), the IP bound to the next server at once                                                                                                                                                 |
| The booted URL called by a real server               |               | proven live      | the shell boot script ran and the row moved to `booted`                                                                                                                                                                                    |
| A lost create reply reconciled by token              |               | proven live      | an `unknown` row found its planted server by token on the next `tick`, then was deleted                                                                                                                                                    |
| The sweep keeps to its own fleet                     |               | proven live      | the planted orphan server and rule group deleted; another fleet's server and group, and the `default-allow-*` rules, only reported                                                                                                         |
| Adoption                                             |               | unit-tested only | never run live                                                                                                                                                                                                                             |
| Protection                                           |               | unit-tested only | never run live                                                                                                                                                                                                                             |
| Usage against real billing                           |               | unit-tested only | never run live                                                                                                                                                                                                                             |
| A reserved IP binds in any zone of its region        |               | proven live      | an IP made in us-central1-a bound in the insert of a server in us-central1-b; an adopted address passed the pin and its create failed `FOREIGN` with no instance made; a failover between zones can't be provoked, so it stays unit-tested |
| Region quotas shown per zone                         |               | proven live      | a sync stored us-central1's 113 region quotas at us-central1-a and -b, beside the project's 48 (headroom `CPUS` 200, `INSTANCES` 24, `IN_USE_ADDRESSES` 8)                                                                                 |
| A declared network and subnetwork                    |               | proven live      | a server through an account with `gcp: { network: "cflt-net" }` went on `cflt-net` and its one us-central1 subnetwork, found on its own; its group's 7 rules were on `cflt-net`; port 80 answered, 22 dropped; `networks.get` recorded     |
| A lone firewall rule's delete refused in the adapter |               | unit-tested only | live, an adopted `default-allow-icmp`'s delete was refused (`deleteRefused`) and the rule stayed, but by the fleet-id check before the adapter; the adapter's own refusal (a forged carrier) is unit-tested                                |

Also not proven live:

- a capacity refusal, and the hop to a region's next zone;
- Hyperdisk-only series, OS Login, and a project without the `default` network;
- of the paths added in 0.3.0: the failover between zones of an IP's region, the adapter's own refusal of a lone rule's delete, an auto-mode network's subnetwork picked on its own, and a region with several subnetworks.

The traffic check and the 0.3.0 paths ran on 2026-12-11 in a throwaway project of their own, `convex-fleet-livetest`; their evidence is [`test/live/results/2026-12-11-gcp-0.3.0.md`](https://github.com/sayedhfatimi/convex-fleet/blob/main/test/live/results/2026-12-11-gcp-0.3.0.md).

Found and fixed: **a reserved IP bound again right after its server's delete was refused** (400 `invalidResourceUsage`, "External IP address … is already in-use"): the delete returned once Google accepted it, while the instance still held the address. The delete now waits on its operation (about 25 s in a reproduction, about 140 s through the component), and the step re-ran clean.

Timings: a create to `created` in about 38 s and to `booted` in about 58 s; an image of a running server `READY` in about 2.5 minutes; the catalog sync about 40 s (76 pages of the aggregated machine-type listing and 7 SKU pages, 620 types in 130 zones).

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
| GCP          | `n2-standard-2` us-central1 0.097118, europe-west4 0.106916 (hourly; e2 shared-core types unpriced by design)                          | Google's Compute Engine pricing page, read by the orchestrator on 2026-12-11                                               | **matches**, both                                                                |

### Failover matchers

A provider's `failover.capacity` or `failover.quota` is `true` only for a class with at least one matcher proven live in this run. Hetzner's and AWS's flags were already `true` from their documentation and stay so. GCP's are `true` from Google's documentation, and its live test (2026-12-11) proved its quota matcher (403 `QUOTA_EXCEEDED`, "Quota 'CPUS_ALL_REGIONS' exceeded"); no capacity refusal was provoked. A matcher proven live means the refusal was recorded and classed; the failover itself, a create moving to the region's next candidate, was not run live on any provider.

| Provider     | Class    | Matches                                                                                                                          | Status                                                                                                                                                                                      | Flag             |
| ------------ | -------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| Hetzner      | capacity | code `resource_unavailable`                                                                                                      | documented                                                                                                                                                                                  | `capacity: true` |
| Hetzner      | capacity | code `placement_error`                                                                                                           | unverified (a documented create error; capacity assumed)                                                                                                                                    |                  |
| Hetzner      | quota    | code `resource_limit_exceeded`                                                                                                   | documented                                                                                                                                                                                  | `quota: true`    |
| AWS          | capacity | codes `InsufficientInstanceCapacity`, `InsufficientAddressCapacity`, `Unsupported`                                               | documented                                                                                                                                                                                  | `capacity: true` |
| AWS          | quota    | codes `VcpuLimitExceeded`, `InstanceLimitExceeded`, `AddressLimitExceeded`, `SecurityGroupLimitExceeded`                         | documented (`VcpuLimitExceeded` not reproduced live)                                                                                                                                        | `quota: true`    |
| Vultr        | capacity | 400 "…plan is not available in the selected region"                                                                              | proven live (`vultr/createInstance.planUnavailable.json`)                                                                                                                                   | `capacity: true` |
| Vultr        | quota    | none                                                                                                                             | not present                                                                                                                                                                                 | `quota: false`   |
| Linode       | capacity | 400 "Resource creation in this region is currently restricted…"                                                                  | proven live (`linode/postLinodeInstance.regionRestricted.json`)                                                                                                                             | `capacity: true` |
| Linode       | quota    | none                                                                                                                             | not present                                                                                                                                                                                 | `quota: false`   |
| DigitalOcean | capacity | 422 "Size is not available in this region."                                                                                      | proven live (`digitalocean/createDroplet.sizeUnavailable.json`)                                                                                                                             | `capacity: true` |
| DigitalOcean | quota    | none                                                                                                                             | not present                                                                                                                                                                                 | `quota: false`   |
| GCP          | capacity | codes `ZONE_RESOURCE_POOL_EXHAUSTED`, `ZONE_RESOURCE_POOL_EXHAUSTED_WITH_DETAILS`, `REGION_RESOURCE_POOL_EXHAUSTED_WITH_DETAILS` | documented                                                                                                                                                                                  | `capacity: true` |
| GCP          | quota    | codes `QUOTA_EXCEEDED`, `quotaExceeded`                                                                                          | proven live: `QUOTA_EXCEEDED` (403 "Quota 'CPUS_ALL_REGIONS' exceeded", [GCP results](#gcp-results-us-central1-a-e2-micro), `src/providers/gcp/errors.test.ts`); `quotaExceeded` documented | `quota: true`    |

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
- **`CREATING_STUCK_MS` (15 minutes)**: a create's requests now time out after 60 s, or 120 s on Linode, and a GCP create waits on its operation for about four minutes at most, so a create action ends well inside it.
- **Vultr's attach poll (36 reads, 5 s apart, about 3 minutes) and DigitalOcean's (12 reads, 5 s apart, about 1 minute)**: both providers had their servers ready within about 30 s.
- **The retry window for attach, power and delete (8 attempts, counting the first, so 7 backoffs from 2 s, doubling: 254 s, about 4.2 minutes)** covers the busy spells and release lags seen: Linode about 50 s, Vultr up to 124 s, EC2 about 27 s. DigitalOcean's 35-minute IP hold was longer, and is covered by `deleteStuck` and its 15-minute recheck, which retries until the resource is gone.
- **The image miss window (24 hours) and the sweep grace (1 hour)**: no image took more than about 6 minutes to become available, and the grace made AWS's untimed security groups wait for a second sweep, as designed.
- **Linode's delete while provisioning** went through at once, and a 5-minute `expiresAt` raised no `deleteStuck`.
