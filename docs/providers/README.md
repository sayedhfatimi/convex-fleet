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

Every adapter is **experimental** until it passes its live test against a real account. None has run yet; [Verified live](../verified-live.md) lists what each test must prove. An experimental adapter follows its provider's published API reference, and its suite runs against recorded replies built from it.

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
| `failover.capacity`        | yes        | yes          | no            | no                   | no                   |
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

- **Hetzner:** names and key fingerprints are unique per project, so use one project per fleet, or a distinct key per fleet. A firewall still applied to a server the fleet doesn't own can't be deleted (`resource_in_use`). User data runs only for servers from system images. A firewall can't deny all outbound traffic (`outbound: []` is `CAPABILITY`). Stock is "only an indicator", and there is no limits API.
- **AWS:** firewalls and keys are made per region, and an instance takes one key pair. Images are regional and copied as new images. Prices come from the Price List API, best effort, and there is no stock signal. Declare the account's `catalog.types`, or name it in a region, or its catalog lists no types.
- **Vultr:** a server takes one firewall group, and groups take no outbound rules (a declared `outbound`, even `[]`, is `CAPABILITY`). Reserved IPs attach once the instance is active. Don't turn on Vultr's API IP allowlist ([Security](../security.md#provider-ip-allowlists)). Capacity and quota refusals don't fail over until the live test records them.
- **Linode:** a server takes one firewall, keys go inline, and boot scripts work only in regions with the `Metadata` capability. Reserved IPs carry no fleet id until their tags are proven live. Capacity and quota refusals don't fail over until the live test records them.
- **DigitalOcean:** firewalls apply by tag; images are regional and a copy is a transfer that keeps the image's id. Reserved IPs have nowhere to carry the fleet id, so the sweep only reports them. Boot scripts work only in regions with the `metadata` feature. An account takes a public key once, so dev and prod sharing an account can't both register the same key (`VALIDATION`; see [Firewalls and SSH keys](../firewalls-and-keys.md#provider-limits)). Capacity and quota refusals don't fail over until the live test records them.
