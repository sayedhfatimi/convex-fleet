# Providers

This page lists the five providers the component ships adapters for, each one's status, and what each adapter declares it can do. Asking a provider for something its adapter doesn't declare throws `CAPABILITY`, naming the capability: nothing is flattened or emulated.

## Status

| `provider`     | Provider        | Status       | Credentials                       |
| -------------- | --------------- | ------------ | --------------------------------- |
| `hetzner`      | Hetzner Cloud   | experimental | a project API token               |
| `aws`          | Amazon EC2      | experimental | access keys (and a session token) |
| `vultr`        | Vultr           | experimental | a personal API key                |
| `linode`       | Linode (Akamai) | experimental | a personal access token           |
| `digitalocean` | DigitalOcean    | experimental | a personal access token           |

An adapter is **supported** once its live test against a real account has proven every capability it declares: every row of the matrix below, except the failover classes (`failover.capacity` and `failover.quota`), whose proof is tracked separately in the [failover table](../verified-live.md#failover-matchers). Until then it is **experimental**: it follows its provider's published API reference and what its live test recorded, and its suite runs against recorded replies. Each adapter's live test ran on 2026-12-10 ([Verified live](../verified-live.md)), and all five stay experimental:

- **Hetzner: experimental.** Every resource kind and operation passed live, but outbound firewall rules (`firewalls.outbound`) were not exercised, and the 32 KiB boot script limit (`bootScript.maxBytes`) was not tried.
- **AWS: experimental.** A create pinned to a copied image's location (`images.regional`) is unit-tested only; outbound and ICMPv6 rules, whether `CreateImage` reboots (`images.snapshotReboots`) and the 16 KB boot script limit were not exercised.
- **Vultr: experimental.** Whether a snapshot reboots (`images.snapshotReboots`, declared no) and the 64 KiB boot script limit are unproven. `reserved_ipv4` at create was proven live but is not enabled: `afterReady` stays the 0.1.0 default.
- **Linode: experimental.** Outbound firewall rules and the boot script limit were not exercised. Reserved IPs keep their tags and the tag filter finds them, but they don't carry the fleet id yet (`carriers.reservedIp` is `none`).
- **DigitalOcean: experimental.** Power, snapshots and image transfers (`power`, `images.copy`) were not run live (that run's create was refused), and outbound rules and the boot script limit were not exercised.

Every adapter calls its provider's HTTP API with `fetch` in Convex's default runtime: no provider SDK and no Node actions. AWS requests are signed with SigV4 by [aws4fetch](https://github.com/mhart/aws4fetch).

## The capability matrix

The values are the adapters' own declarations, and [`capabilities`](../reference/catalog.md#capabilities) returns them at runtime. A test keeps this table equal to them.

| Capability                 | `hetzner`  | `aws`        | `vultr`       | `linode`             | `digitalocean`       |
| -------------------------- | ---------- | ------------ | ------------- | -------------------- | -------------------- |
| `reservedIps.attach`       | `atCreate` | `afterReady` | `afterReady`  | `atCreate`           | `afterReady`         |
| `reservedIps.pinsLocation` | yes        | yes          | yes           | yes                  | yes                  |
| `scope.firewall`           | `account`  | `location`   | `account`     | `account`            | `account`            |
| `scope.sshKey`             | `account`  | `location`   | `account`     | `account`            | `account`            |
| `firewalls.attach`         | `atCreate` | `atCreate`   | `atCreate`    | `atCreate`           | `selectorTag`        |
| `firewalls.outbound`       | yes        | yes          | no            | yes                  | yes                  |
| `sshKeys`                  | `object`   | `object`     | `object`      | `inline`             | `object`             |
| `images.regional`          | no         | yes          | no            | no                   | yes                  |
| `images.copy`              | no         | `newObject`  | no            | no                   | `sameObject`         |
| `images.snapshotReboots`   | no         | yes          | no            | no                   | no                   |
| `power`                    | yes        | yes          | yes           | yes                  | yes                  |
| `stock`                    | yes        | no           | yes           | yes                  | yes                  |
| `quotas`                   | no         | yes          | no            | no                   | yes                  |
| `prices`                   | `complete` | `bestEffort` | `complete`    | `complete`           | `complete`           |
| `bootScript.encoding`      | `plain`    | `base64`     | `base64`      | `base64`             | `plain`              |
| `bootScript.maxBytes`      | 32768      | 16384        | 65536         | 49149                | 65536                |
| `bootScript.gate`          | `none`     | `none`       | `none`        | `locationCapability` | `locationCapability` |
| `carriers.server`          | `labels`   | `tags`       | `tags`        | `tags`               | `tags`               |
| `carriers.reservedIp`      | `labels`   | `tags`       | `name`        | `none`               | `none`               |
| `carriers.firewall`        | `labels`   | `tags`       | `description` | `tags`               | `name`               |
| `carriers.sshKey`          | `labels`   | `tags`       | `name`        | `none`               | `name`               |
| `carriers.image`           | `labels`   | `tags`       | `description` | `tags`               | `name`               |
| `failover.capacity`        | yes        | yes          | yes           | yes                  | yes                  |
| `failover.quota`           | yes        | yes          | no            | no                   | no                   |

What each row means:

- `reservedIps.attach`: when a reserved IP is bound: in the create (`atCreate`), or once the server is ready (`afterReady`). `pinsLocation`: an IP pins a create to its location.
- `scope.firewall`, `scope.sshKey`: whether declared firewalls and keys are made once per account, or once per location (AWS: security groups and key pairs belong to a region).
- `firewalls.attach`: named in the create (`atCreate`), or applied to servers by a tag the firewall selects (`selectorTag`). `firewalls.outbound`: the provider takes outbound rules. `outbound` omitted allows all outbound everywhere; `outbound: []` denies all, and is `CAPABILITY "firewalls.outbound"` on Hetzner (no outbound rules means allow all there) and on Vultr ([Firewalls and keys](../firewalls-and-keys.md#declaring-them)).
- `sshKeys`: keys are provider objects (`object`), or go as text in the create (`inline`, no object and no row).
- `images.regional`: an image lives in one location, so it pins a create's location. `images.copy`: a copy is a new image (`newObject`) or adds a location to the same image (`sameObject`). `images.snapshotReboots`: taking one reboots the server unless asked not to.
- `power`: power on, off and reboot. `stock`: the catalog has a stock signal. `quotas`: the catalog has account limits. `prices`: every type priced (`complete`), or possibly not (`bestEffort`).
- `bootScript.encoding` and `bootScript.maxBytes`: how a boot script is sent, and its limit in bytes before encoding. `bootScript.gate`: whether only some locations take one (`locationCapability`, as the catalog records).
- `carriers.<kind>`: where each kind carries the fleet id ([The register](../the-register.md#a-row-before-every-call)). `none` is a kind the sweep only reports.
- `failover.capacity`, `failover.quota`: whether the adapter classifies capacity and quota refusals, so a region fails over on them ([Regions and failover](../regions-and-failover.md#what-fails-over)).

## Notes by provider

- **Every provider with reserved IPs:** a reserved IP freed by a delete can take up to about 30 s to rebind (Vultr was seen holding one for up to about two minutes). Where the IP attaches once the server is ready (AWS, Vultr, DigitalOcean), convex-fleet retries the attach; where it is bound in the create (Hetzner, Linode), a create sent before the IP is free wasn't tried live.

- **Hetzner:** names and key fingerprints are unique per project, so use one project per fleet, or a distinct key per fleet. A firewall still applied to a server the fleet doesn't own can't be deleted (`resource_in_use`). User data runs only for servers from system images. A firewall can't deny all outbound traffic (`outbound: []` is `CAPABILITY`). Stock is "only an indicator", and there is no limits API.
- **AWS:** firewalls and keys are made per region, and an instance takes one key pair. Images are regional and copied as new images. Prices come from the Price List API, best effort, and there is no stock signal. Declare the account's `catalog.types`, or name it in a region, or its catalog lists no types.
- **Vultr:** a server takes one firewall group, and groups take no outbound rules (a declared `outbound`, even `[]`, is `CAPABILITY`). Reserved IPs attach once the instance is active. Don't turn on Vultr's API IP allowlist ([Security](../security.md#provider-ip-allowlists)). A plan the region doesn't offer is a capacity refusal and fails over (recorded live); quota refusals don't fail over until one is recorded. Ubuntu 24.04 needs a plan with at least 1 GB of memory (`vc2-1c-0.5gb` is refused for it): the catalog can't know an image's minimum, so the create is refused by Vultr.
- **Linode:** a server takes one firewall, keys go inline, and boot scripts work only in regions with the `Metadata` capability. Reserved IPs carry no fleet id until their tags are proven live. A region restricted for new resources is a capacity refusal and fails over (recorded live); quota refusals don't fail over until one is recorded. A shutdown or boot sent while another action runs (just after a reboot, say) is answered "Linode busy." for about 50 s and is retried. Tags are account-level objects on Linode, and deleting one strips it from everything carrying it. A delete removes its resource's token tag once nothing carries it. The fleet tag (`convex-fleet-fleet:`) is shared by every resource of the fleet and is never deleted, since a create could take it up between the check and the delete; an operator may remove an empty one by hand. A token without the account scope can't delete tags at all, so give the token that scope, or have an operator remove empty `convex-fleet-token:` tags now and then.
- **DigitalOcean:** firewalls apply by tag; images are regional and a copy is a transfer that keeps the image's id. Reserved IPs have nowhere to carry the fleet id, so the sweep only reports them. Boot scripts work only in regions with the `metadata` feature. An account takes a public key once, so dev and prod sharing an account can't both register the same key (`VALIDATION`; see [Firewalls and SSH keys](../firewalls-and-keys.md#provider-limits)). A size the region doesn't offer is a capacity refusal and fails over (recorded live); the droplet-limit (quota) refusal doesn't fail over until one is recorded. A deleted droplet's or image's token tag, and a deleted firewall's selector tag, are removed once nothing carries them. A droplet's delete never removes its firewalls' selector tags, which go only with their firewall; the fleet tag is never removed.
