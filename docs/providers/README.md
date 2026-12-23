# Providers

This page lists the six providers the component ships adapters for, each one's status, what each adapter declares it can do, and which of those its live test proved. Asking a provider for something its adapter doesn't declare throws `CAPABILITY`, naming the capability: nothing is flattened or emulated.

## Status

| `provider`     | Provider              | Status    | Credentials                              |
| -------------- | --------------------- | --------- | ---------------------------------------- |
| `hetzner`      | Hetzner Cloud         | supported | a project API token                      |
| `aws`          | Amazon EC2            | supported | access keys (and a session token)        |
| `vultr`        | Vultr                 | supported | a personal API key                       |
| `linode`       | Linode (Akamai)       | supported | a personal access token                  |
| `digitalocean` | DigitalOcean          | supported | a personal access token                  |
| `gcp`          | Google Compute Engine | supported | a service-account key or an access token |

Hetzner, AWS, Vultr, Linode, DigitalOcean and GCP are **supported, with the capabilities proven live listed per provider**. An adapter is supported once it has passed its live test against a real account, and the first five passed theirs on 2026-12-10, GCP its own on 2026-12-11 ([Verified live](../verified-live.md)). Passing doesn't mean every capability was proven live: [Capabilities by provider](#capabilities-by-provider) marks each one, and names what each live test left unproven.

Every adapter calls its provider's HTTP API with `fetch` in Convex's default runtime: no provider SDK and no Node actions. AWS requests are signed with SigV4 by [aws4fetch](https://github.com/mhart/aws4fetch).

## The capability matrix

The values are the adapters' own declarations, and [`capabilities`](../reference/catalog.md#capabilities) returns them at runtime. A test keeps this table equal to them.

| Capability                  | `hetzner`  | `aws`        | `vultr`       | `linode`             | `digitalocean`       | `gcp`         |
| --------------------------- | ---------- | ------------ | ------------- | -------------------- | -------------------- | ------------- |
| `reservedIps.attach`        | `atCreate` | `afterReady` | `afterReady`  | `atCreate`           | `afterReady`         | `atCreate`    |
| `reservedIps.pinsLocation`  | yes        | yes          | yes           | yes                  | yes                  | yes           |
| `scope.firewall`            | `account`  | `location`   | `account`     | `account`            | `account`            | `account`     |
| `scope.sshKey`              | `account`  | `location`   | `account`     | `account`            | `account`            | `account`     |
| `firewalls.attach`          | `atCreate` | `atCreate`   | `atCreate`    | `atCreate`           | `selectorTag`        | `selectorTag` |
| `firewalls.outbound`        | yes        | yes          | no            | yes                  | yes                  | yes           |
| `firewalls.denyAllOutbound` | no         | yes          | no            | yes                  | yes                  | yes           |
| `sshKeys`                   | `object`   | `object`     | `object`      | `inline`             | `object`             | `inline`      |
| `images.regional`           | no         | yes          | no            | no                   | yes                  | no            |
| `images.copy`               | no         | `newObject`  | no            | no                   | `sameObject`         | no            |
| `images.snapshotReboots`    | no         | yes          | no            | no                   | no                   | no            |
| `power`                     | yes        | yes          | yes           | yes                  | yes                  | yes           |
| `stock`                     | yes        | no           | yes           | yes                  | yes                  | no            |
| `quotas`                    | no         | yes          | no            | no                   | yes                  | yes           |
| `prices`                    | `complete` | `bestEffort` | `complete`    | `complete`           | `complete`           | `bestEffort`  |
| `bootScript.encoding`       | `plain`    | `base64`     | `base64`      | `base64`             | `plain`              | `plain`       |
| `bootScript.maxBytes`       | 32768      | 16384        | 65536         | 49149                | 65536                | 262144        |
| `bootScript.gate`           | `none`     | `none`       | `none`        | `locationCapability` | `locationCapability` | `none`        |
| `carriers.server`           | `labels`   | `tags`       | `tags`        | `tags`               | `tags`               | `labels`      |
| `carriers.reservedIp`       | `labels`   | `tags`       | `name`        | `none`               | `none`               | `name`        |
| `carriers.firewall`         | `labels`   | `tags`       | `description` | `tags`               | `name`               | `description` |
| `carriers.sshKey`           | `labels`   | `tags`       | `name`        | `none`               | `name`               | `none`        |
| `carriers.image`            | `labels`   | `tags`       | `description` | `tags`               | `name`               | `labels`      |
| `failover.capacity`         | yes        | yes          | yes           | yes                  | yes                  | yes           |
| `failover.quota`            | yes        | yes          | no            | no                   | no                   | yes           |

What each row means:

- `reservedIps.attach`: when a reserved IP is bound: in the create (`atCreate`), or once the server is ready (`afterReady`). `pinsLocation`: an IP pins a create to its location.
- `scope.firewall`, `scope.sshKey`: whether declared firewalls and keys are made once per account, or once per location (AWS: security groups and key pairs belong to a region).
- `firewalls.attach`: named in the create (`atCreate`), or applied to servers by a tag the firewall selects (`selectorTag`). `firewalls.outbound`: the provider takes outbound rules. `firewalls.denyAllOutbound`: the provider can express `outbound: []`, deny all outbound. `outbound` omitted allows all outbound everywhere; `outbound: []` denies all, and where `denyAllOutbound` is `no` (Hetzner, where no outbound rules means allow all, and Vultr) a direct create naming it is refused with `CAPABILITY "firewalls.outbound"` at the call, before any write, and a region create skips those candidates, refused the same way only when no candidate is left ([Firewalls and keys](../firewalls-and-keys.md#declaring-them)).
- `sshKeys`: keys are provider objects (`object`), or go as text in the create (`inline`, no object and no row).
- `images.regional`: an image lives in one location, so it pins a create's location. `images.copy`: a copy is a new image (`newObject`) or adds a location to the same image (`sameObject`). `images.snapshotReboots`: taking one reboots the server unless asked not to.
- `power`: power on, off and reboot. `stock`: the catalog has a stock signal. `quotas`: the catalog has account limits. `prices`: every type priced (`complete`), or possibly not (`bestEffort`).
- `bootScript.encoding` and `bootScript.maxBytes`: how a boot script is sent, and its limit in bytes before encoding. `bootScript.gate`: whether only some locations take one (`locationCapability`, as the catalog records).
- `carriers.<kind>`: where each kind carries the fleet id ([The register](../the-register.md#a-row-before-every-call)). `none` is a kind the sweep only reports.
- `failover.capacity`, `failover.quota`: whether the adapter classifies capacity and quota refusals, so a region fails over on them ([Regions and failover](../regions-and-failover.md#what-fails-over)).

## Capabilities by provider

Each provider's table has a row for every capability its adapter declares, in the matrix's order, then rows for behaviours worth knowing. Each row has one of three marks:

- **proven live**: the live test on 2026-12-10 exercised it against the real provider, and it held.
- **unit-tested only**: the adapter's or the component's suite covers it, against recorded or documented replies, but no live test proved it. A `no` usually has this mark: it declares what the provider lacks, which a live test can't show.
- **not enabled**: proven live, but switched off in 0.1.0.

The failover rows say whether a refusal of that class fails over to a region's next candidate (`yes`) or not (`no`). That hop never ran live on any provider, so every failover row is unit-tested only. The matcher rows say whether a refusal of that class was recorded live and classed (capacity on Vultr, Linode and DigitalOcean; quota on GCP, on 2026-12-11) or rests on the provider's documentation (Hetzner's and AWS's matchers, and GCP's capacity matcher); GCP's is the only quota refusal recorded live. [Failover matchers](../verified-live.md#failover-matchers) lists what each class matches. [Verified live](../verified-live.md#per-provider) gives each row's evidence, and [Gaps still to prove](../verified-live.md#gaps-still-to-prove) everything the live tests left open.

### Hetzner

Live test: hel1, `cpx02`.

| Capability                                         | Declared   | Status           |
| -------------------------------------------------- | ---------- | ---------------- |
| `reservedIps.attach`                               | `atCreate` | proven live      |
| `reservedIps.pinsLocation`                         | yes        | unit-tested only |
| `scope.firewall`                                   | `account`  | proven live      |
| `scope.sshKey`                                     | `account`  | proven live      |
| `firewalls.attach`                                 | `atCreate` | proven live      |
| `firewalls.outbound`                               | yes        | unit-tested only |
| `firewalls.denyAllOutbound`                        | no         | unit-tested only |
| `sshKeys`                                          | `object`   | proven live      |
| `images.regional`                                  | no         | unit-tested only |
| `images.copy`                                      | no         | unit-tested only |
| `images.snapshotReboots`                           | no         | unit-tested only |
| `power`                                            | yes        | proven live      |
| `stock`                                            | yes        | proven live      |
| `quotas`                                           | no         | unit-tested only |
| `prices`                                           | `complete` | proven live      |
| `bootScript.encoding`                              | `plain`    | proven live      |
| `bootScript.maxBytes`                              | 32768      | unit-tested only |
| `bootScript.gate`                                  | `none`     | proven live      |
| `carriers.server`                                  | `labels`   | proven live      |
| `carriers.reservedIp`                              | `labels`   | unit-tested only |
| `carriers.firewall`                                | `labels`   | proven live      |
| `carriers.sshKey`                                  | `labels`   | proven live      |
| `carriers.image`                                   | `labels`   | unit-tested only |
| `failover.capacity`                                | yes        | unit-tested only |
| `failover.quota`                                   | yes        | unit-tested only |
| The capacity matcher                               |            | unit-tested only |
| The quota matcher                                  |            | unit-tested only |
| A snapshot taken while off, then deleted           |            | proven live      |
| A `udp` rule with no ports stored as `1-65535`     |            | proven live      |
| The architecture resolved from the image name      |            | proven live      |
| A second key with the same public key refused      |            | proven live      |
| `423 locked` on a delete retried                   |            | unit-tested only |
| `422 resource_in_use` for a firewall still applied |            | unit-tested only |
| `422 firewall_already_applied` taken as attached   |            | unit-tested only |
| A server's `ipv6` as its `/64` network             |            | unit-tested only |
| The booted URL called by a real server             |            | proven live      |
| A lost create reply reconciled by token            |            | proven live      |
| The sweep keeps to its own fleet                   |            | proven live      |
| Adoption                                           |            | unit-tested only |
| Protection                                         |            | unit-tested only |
| Usage against real billing                         |            | unit-tested only |

Also not proven live: user data running only for servers from system images, and a create naming a primary IP before its last server's delete has released it.

### AWS

Live test: eu-central-1, `t4g.nano`, with eu-west-1 for image copies.

| Capability                                               | Declared     | Status           |
| -------------------------------------------------------- | ------------ | ---------------- |
| `reservedIps.attach`                                     | `afterReady` | proven live      |
| `reservedIps.pinsLocation`                               | yes          | unit-tested only |
| `scope.firewall`                                         | `location`   | proven live      |
| `scope.sshKey`                                           | `location`   | proven live      |
| `firewalls.attach`                                       | `atCreate`   | proven live      |
| `firewalls.outbound`                                     | yes          | unit-tested only |
| `firewalls.denyAllOutbound`                              | yes          | unit-tested only |
| `sshKeys`                                                | `object`     | proven live      |
| `images.regional`                                        | yes          | unit-tested only |
| `images.copy`                                            | `newObject`  | proven live      |
| `images.snapshotReboots`                                 | yes          | unit-tested only |
| `power`                                                  | yes          | proven live      |
| `stock`                                                  | no           | unit-tested only |
| `quotas`                                                 | yes          | proven live      |
| `prices`                                                 | `bestEffort` | proven live      |
| `bootScript.encoding`                                    | `base64`     | proven live      |
| `bootScript.maxBytes`                                    | 16384        | unit-tested only |
| `bootScript.gate`                                        | `none`       | proven live      |
| `carriers.server`                                        | `tags`       | proven live      |
| `carriers.reservedIp`                                    | `tags`       | unit-tested only |
| `carriers.firewall`                                      | `tags`       | proven live      |
| `carriers.sshKey`                                        | `tags`       | proven live      |
| `carriers.image`                                         | `tags`       | unit-tested only |
| `failover.capacity`                                      | yes          | unit-tested only |
| `failover.quota`                                         | yes          | unit-tested only |
| The capacity matcher                                     |              | unit-tested only |
| The quota matcher                                        |              | unit-tested only |
| A security group and key pair made in a second region    |              | unit-tested only |
| `CreateImage`, then `DeregisterImage` with its snapshots |              | proven live      |
| The catalog sync, with its us-east-1 reads allowed       |              | proven live      |
| The booted URL called by a real server                   |              | proven live      |
| The instance metadata defaults (0.7.0)                   |              | proven live      |
| The boot script under them                               |              | proven live      |
| A lost create reply reconciled by token                  |              | proven live      |
| The sweep keeps to its own fleet                         |              | proven live      |
| Adoption                                                 |              | unit-tested only |
| Protection                                               |              | unit-tested only |
| Usage against real billing                               |              | unit-tested only |

Also not proven live: the catalog for a key limited to one region (it reads `DescribeRegions` and `DescribeInstanceTypes` in us-east-1, so such a key can't sync it; a 0.1.x follow-up), ICMPv6 and IPv6 rule forms, `ModifyInstanceAttribute` replacing an instance's security groups, and tags added after create to Elastic IPs and key pairs, which adoption needs.

### Vultr

Live test: ewr, `vc2-1c-1gb`.

| Capability                                                      | Declared      | Status           |
| --------------------------------------------------------------- | ------------- | ---------------- |
| `reservedIps.attach`                                            | `afterReady`  | proven live      |
| `reservedIps.pinsLocation`                                      | yes           | unit-tested only |
| `scope.firewall`                                                | `account`     | proven live      |
| `scope.sshKey`                                                  | `account`     | proven live      |
| `firewalls.attach`                                              | `atCreate`    | proven live      |
| `firewalls.outbound`                                            | no            | unit-tested only |
| `firewalls.denyAllOutbound`                                     | no            | unit-tested only |
| `sshKeys`                                                       | `object`      | proven live      |
| `images.regional`                                               | no            | unit-tested only |
| `images.copy`                                                   | no            | unit-tested only |
| `images.snapshotReboots`                                        | no            | unit-tested only |
| `power`                                                         | yes           | proven live      |
| `stock`                                                         | yes           | unit-tested only |
| `quotas`                                                        | no            | unit-tested only |
| `prices`                                                        | `complete`    | unit-tested only |
| `bootScript.encoding`                                           | `base64`      | proven live      |
| `bootScript.maxBytes`                                           | 65536         | unit-tested only |
| `bootScript.gate`                                               | `none`        | proven live      |
| `carriers.server`                                               | `tags`        | proven live      |
| `carriers.reservedIp`                                           | `name`        | unit-tested only |
| `carriers.firewall`                                             | `description` | proven live      |
| `carriers.sshKey`                                               | `name`        | proven live      |
| `carriers.image`                                                | `description` | unit-tested only |
| `failover.capacity`                                             | yes           | unit-tested only |
| `failover.quota`                                                | no            | unit-tested only |
| The capacity matcher                                            |               | proven live      |
| The quota matcher                                               |               | unit-tested only |
| `reserved_ipv4` at create                                       |               | not enabled      |
| A delete while provisioning                                     |               | proven live      |
| A snapshot, then deleted                                        |               | proven live      |
| A plan offered only with a private network counted out of stock |               | unit-tested only |
| The booted URL called by a real server                          |               | proven live      |
| A lost create reply reconciled by token                         |               | proven live      |
| The sweep keeps to its own fleet                                |               | proven live      |
| Adoption                                                        |               | unit-tested only |
| Protection                                                      |               | unit-tested only |
| Usage against real billing                                      |               | unit-tested only |

Also not proven live: detaching a firewall group, how firewall rules are echoed back, and the tag filter matching exactly rather than by prefix.

### Linode

Live test: gb-lon, `g6-nanode-1`.

| Capability                                       | Declared             | Status           |
| ------------------------------------------------ | -------------------- | ---------------- |
| `reservedIps.attach`                             | `atCreate`           | proven live      |
| `reservedIps.pinsLocation`                       | yes                  | unit-tested only |
| `scope.firewall`                                 | `account`            | proven live      |
| `scope.sshKey`                                   | `account`            | unit-tested only |
| `firewalls.attach`                               | `atCreate`           | proven live      |
| `firewalls.outbound`                             | yes                  | unit-tested only |
| `firewalls.denyAllOutbound`                      | yes                  | unit-tested only |
| `sshKeys`                                        | `inline`             | proven live      |
| `images.regional`                                | no                   | unit-tested only |
| `images.copy`                                    | no                   | unit-tested only |
| `images.snapshotReboots`                         | no                   | unit-tested only |
| `power`                                          | yes                  | proven live      |
| `stock`                                          | yes                  | unit-tested only |
| `quotas`                                         | no                   | unit-tested only |
| `prices`                                         | `complete`           | proven live      |
| `bootScript.encoding`                            | `base64`             | proven live      |
| `bootScript.maxBytes`                            | 49149                | unit-tested only |
| `bootScript.gate`                                | `locationCapability` | proven live      |
| `carriers.server`                                | `tags`               | proven live      |
| `carriers.reservedIp`                            | `none`               | not enabled      |
| `carriers.firewall`                              | `tags`               | proven live      |
| `carriers.sshKey`                                | `none`               | proven live      |
| `carriers.image`                                 | `tags`               | unit-tested only |
| `failover.capacity`                              | yes                  | unit-tested only |
| `failover.quota`                                 | no                   | unit-tested only |
| The capacity matcher                             |                      | proven live      |
| The quota matcher                                |                      | unit-tested only |
| A region without `Metadata` takes no boot script |                      | unit-tested only |
| An image, then deleted                           |                      | proven live      |
| A delete while provisioning                      |                      | proven live      |
| A 5-minute `expiresAt` swept                     |                      | proven live      |
| Tag cleanup after a delete                       |                      | unit-tested only |
| The booted URL called by a real server           |                      | proven live      |
| A lost create reply reconciled by token          |                      | proven live      |
| The sweep keeps to its own fleet                 |                      | proven live      |
| Adoption                                         |                      | unit-tested only |
| Protection                                       |                      | unit-tested only |
| Usage against real billing                       |                      | unit-tested only |

Also not proven live: a firewall on an account using Linode interfaces, attaching a firewall after create, a create naming a reserved IP before its last server's delete has released it, and reserved-IP list paging.

### DigitalOcean

Live test: fra1, `s-1vcpu-512mb-10gb`.

| Capability                                            | Declared             | Status           |
| ----------------------------------------------------- | -------------------- | ---------------- |
| `reservedIps.attach`                                  | `afterReady`         | proven live      |
| `reservedIps.pinsLocation`                            | yes                  | unit-tested only |
| `scope.firewall`                                      | `account`            | proven live      |
| `scope.sshKey`                                        | `account`            | proven live      |
| `firewalls.attach`                                    | `selectorTag`        | proven live      |
| `firewalls.outbound`                                  | yes                  | unit-tested only |
| `firewalls.denyAllOutbound`                           | yes                  | unit-tested only |
| `sshKeys`                                             | `object`             | proven live      |
| `images.regional`                                     | yes                  | unit-tested only |
| `images.copy`                                         | `sameObject`         | unit-tested only |
| `images.snapshotReboots`                              | no                   | unit-tested only |
| `power`                                               | yes                  | unit-tested only |
| `stock`                                               | yes                  | unit-tested only |
| `quotas`                                              | yes                  | unit-tested only |
| `prices`                                              | `complete`           | proven live      |
| `bootScript.encoding`                                 | `plain`              | proven live      |
| `bootScript.maxBytes`                                 | 65536                | unit-tested only |
| `bootScript.gate`                                     | `locationCapability` | proven live      |
| `carriers.server`                                     | `tags`               | proven live      |
| `carriers.reservedIp`                                 | `none`               | unit-tested only |
| `carriers.firewall`                                   | `name`               | proven live      |
| `carriers.sshKey`                                     | `name`               | unit-tested only |
| `carriers.image`                                      | `name`               | unit-tested only |
| `failover.capacity`                                   | yes                  | unit-tested only |
| `failover.quota`                                      | no                   | unit-tested only |
| The capacity matcher                                  |                      | proven live      |
| The quota matcher                                     |                      | unit-tested only |
| A region without `metadata` takes no boot script      |                      | unit-tested only |
| A delete while provisioning                           |                      | proven live      |
| Tag cleanup after a delete                            |                      | proven live      |
| A droplet's delete keeps its firewalls' selector tags |                      | unit-tested only |
| The booted URL called by a real server                |                      | proven live      |
| A lost create reply reconciled by token               |                      | proven live      |
| The sweep keeps to its own fleet                      |                      | proven live      |
| Adoption                                              |                      | unit-tested only |
| Protection                                            |                      | unit-tested only |
| Usage against real billing                            |                      | unit-tested only |

Also not proven live: quota refusals, power, snapshots and image transfers (the rows above), a droplet's keys read back, re-creating a tag that already exists (adoption), and the text of the `422` a locked droplet answers with.

### GCP

Live test: 2026-12-11, us-central1-a, e2-micro ([results](../verified-live.md#gcp-results-us-central1-a-e2-micro)).

| Capability                                           | Declared      | Status           |
| ---------------------------------------------------- | ------------- | ---------------- |
| `reservedIps.attach`                                 | `atCreate`    | proven live      |
| `reservedIps.pinsLocation`                           | yes           | unit-tested only |
| `scope.firewall`                                     | `account`     | proven live      |
| `scope.sshKey`                                       | `account`     | unit-tested only |
| `firewalls.attach`                                   | `selectorTag` | proven live      |
| `firewalls.outbound`                                 | yes           | proven live      |
| `firewalls.denyAllOutbound`                          | yes           | proven live      |
| `sshKeys`                                            | `inline`      | proven live      |
| `images.regional`                                    | no            | unit-tested only |
| `images.copy`                                        | no            | unit-tested only |
| `images.snapshotReboots`                             | no            | unit-tested only |
| `power`                                              | yes           | proven live      |
| `stock`                                              | no            | unit-tested only |
| `quotas`                                             | yes           | proven live      |
| `prices`                                             | `bestEffort`  | proven live      |
| `bootScript.encoding`                                | `plain`       | proven live      |
| `bootScript.maxBytes`                                | 262144        | unit-tested only |
| `bootScript.gate`                                    | `none`        | proven live      |
| `carriers.server`                                    | `labels`      | proven live      |
| `carriers.reservedIp`                                | `name`        | proven live      |
| `carriers.firewall`                                  | `description` | proven live      |
| `carriers.sshKey`                                    | `none`        | proven live      |
| `carriers.image`                                     | `labels`      | proven live      |
| `failover.capacity`                                  | yes           | unit-tested only |
| `failover.quota`                                     | yes           | unit-tested only |
| The capacity matcher                                 |               | unit-tested only |
| The quota matcher                                    |               | proven live      |
| A firewall's rule group matches its declaration      |               | proven live      |
| The `default` network's allows overridden            |               | proven live      |
| A running server imaged                              |               | proven live      |
| A server's delete frees its reserved IP              |               | proven live      |
| The booted URL called by a real server               |               | proven live      |
| A lost create reply reconciled by token              |               | proven live      |
| The sweep keeps to its own fleet                     |               | proven live      |
| Adoption                                             |               | unit-tested only |
| Protection                                           |               | unit-tested only |
| Usage against real billing                           |               | unit-tested only |
| A reserved IP binds in any zone of its region        |               | proven live      |
| Region quotas shown per zone                         |               | proven live      |
| A declared network and subnetwork                    |               | proven live      |
| A lone firewall rule's delete refused in the adapter |               | unit-tested only |

GCP passed its live test on 2026-12-11. Each row's evidence is in [its results](../verified-live.md#gcp-results-us-central1-a-e2-micro).

## Notes by provider

- **Every provider with reserved IPs:** a reserved IP freed by a delete can take up to about 30 s to rebind (Vultr was seen holding one for up to about two minutes). Where the IP attaches once the server is ready (AWS, Vultr, DigitalOcean), convex-fleet retries the attach; where it is bound in the create (Hetzner, Linode, GCP), a create sent before the IP is free wasn't tried live. Each try reads the IP first: one already on the server (an earlier attach whose reply was lost) is marked attached, not sent again (unit-tested only).

- **Hetzner:** names and key fingerprints are unique per project, so use one project per fleet, or a distinct key per fleet. A firewall still applied to a server the fleet doesn't own can't be deleted (`resource_in_use`). User data runs only for servers from system images. A firewall can't deny all outbound traffic (`outbound: []` is `CAPABILITY`, and a region skips Hetzner candidates for it). Stock is "only an indicator", and there is no limits API.
- **AWS:** firewalls and keys are made per region, and an instance takes one key pair. Servers are created requiring IMDSv2 with a hop limit of 1 (since 0.7.0), so a container behind a bridge network can't read their user data; an account can loosen it ([Accounts and credentials](../accounts-and-credentials.md#what-each-account-needs)). Images are regional and copied as new images. Prices come from the Price List API, best effort, and there is no stock signal. Declare the account's `catalog.types`, or name it in a region, or its catalog lists no types.
- **Vultr:** a server takes one firewall group, and groups take no outbound rules (a declared `outbound`, even `[]`, is `CAPABILITY`). Reserved IPs attach once the instance is active. Don't turn on Vultr's API IP allowlist ([Security](../security.md#provider-ip-allowlists)). A plan the region doesn't offer is a capacity refusal and fails over (recorded live); quota refusals don't fail over until one is recorded. Ubuntu 24.04 needs a plan with at least 1 GB of memory (`vc2-1c-0.5gb` is refused for it): the catalog can't know an image's minimum, so the create is refused by Vultr.
- **Linode:** a server takes one firewall, keys go inline, and boot scripts work only in regions with the `Metadata` capability. Reserved IPs carry no fleet id yet: their tags were kept and found live, but the adapter doesn't read them. A region restricted for new resources is a capacity refusal and fails over (recorded live); quota refusals don't fail over until one is recorded. A shutdown sent just after a reboot was answered "Linode busy." for about 50 s (the only case recorded), and a power call answered so is retried. Tags are account-level objects on Linode, and deleting one strips it from everything carrying it. A delete removes its resource's token tag once nothing carries it, and warns, keeping it, if the tag still lists an object (unit-tested only: the live test's token lacked the account scope). The fleet tag (`convex-fleet-fleet:`) is shared by every resource of the fleet and is never deleted, since a create could take it up between the check and the delete; an operator may remove an empty one by hand. A token without the account scope can't delete tags at all, so give the token that scope, or have an operator remove empty `convex-fleet-token:` tags now and then.
- **DigitalOcean:** firewalls apply by tag; images are regional and a copy is a transfer that keeps the image's id. Reserved IPs have nowhere to carry the fleet id, so the sweep only reports them. Boot scripts work only in regions with the `metadata` feature. An account takes a public key once, so dev and prod sharing an account can't both register the same key (`VALIDATION`; see [Firewalls and SSH keys](../firewalls-and-keys.md#provider-limits)). A size the region doesn't offer is a capacity refusal and fails over (recorded live); the droplet-limit (quota) refusal doesn't fail over until one is recorded. A deleted droplet's or image's token tag, and a deleted firewall's selector tag, are removed once nothing carries them. A droplet's delete never removes its firewalls' selector tags, which go only with their firewall; the fleet tag is never removed. A known limit follows: a firewall deleted while droplets still carry its selector tag leaves that tag on them, and once they are gone it stays behind, empty, since no delete owns it any more. Remove such a `convex-fleet-fw-` tag by hand.
- **GCP:** a location is a zone (`us-central1-a`), and the account is one project. Provider ids: a server's is `<zone>/<name>`, a reserved IP's `<region>/<name>`, a firewall's its selector network tag (`convex-fleet-fw-<row token>`), an image's its name. Servers go on the project's `default` network (a project without one refuses every server create with `VALIDATION`), or on the network and subnetworks an account declares in `gcp` ([Accounts and credentials](../accounts-and-credentials.md#what-each-account-needs)), with an ephemeral external IPv4 unless a reserved IP is named, no service account, and a `pd-balanced` boot disk the image's size (`hyperdisk-balanced` for series that take only Hyperdisk). Names start with a letter: a server or reserved IP name starting with a digit is `VALIDATION` there, so a region create with one fails on its GCP candidate rather than skipping it. A create waits on its zone operation, up to about four minutes, so capacity and quota refusals that Google reports only then still fail a region over; one still running after that is left `unknown` and reconciled by token. Reserved IPs are regional static external addresses bound in the create, pinned to their region, within which an IP-pinned region create fails over; an adopted one passes the pin but can't be bound, as it can't carry the fleet id ([Reserved IPs](../reserved-ips.md#gcp-regional-addresses-pinned-to-a-region)). A firewall is a group of VPC firewall rules whose deny-all at priority 65000 overrides the `default` network's allow rules, and a server with no fleet firewall is open to SSH from anywhere through `default-allow-ssh` ([Firewalls and SSH keys](../firewalls-and-keys.md#gcp-rule-groups-and-inline-keys)). SSH keys go inline for the user `fleet`. The boot script is metadata `startup-script`, run at every boot ([Boot scripts](../boot-scripts.md#provider-limits)). Images are global, never copied, and taken from a running server without a reboot (crash-consistent); base images are `<project>/<family>` references. The catalog lists every type in every zone from one listing; its prices are hourly, best effort, the machine only ([Catalog and prices](../catalog-and-prices.md#gcp-prices)), and its limits are the project's quotas plus each candidate zone's region quotas. The credentials are a service-account key or an access token, with the APIs and permissions listed in [Accounts and credentials](../accounts-and-credentials.md#what-each-account-needs).
