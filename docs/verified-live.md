# Verified live, and what is not yet

This page says what has been checked against real providers, which so far is nothing, and lists, adapter by adapter, what each one's live test must prove before it is called supported.

**Nothing has been verified against a real provider yet.** Every adapter, Hetzner, AWS, Vultr, Linode and DigitalOcean, is **experimental** until it passes its live test against a real account. Until then, each one follows its provider's published API reference and what two production apps had already learnt about it, and nothing more. [Providers](providers/README.md) marks each one's status.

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

Each adapter's results are recorded here, with the date, the account's location and what passed and failed. The live tests run from `test/live/` (its driver's header says how) against throwaway accounts, on a deployment of their own.

### The component on a real deployment (2026-12-10)

- **Fixed: provider request bodies.** Convex's runtime sends a `Request` object's body chunked, with no `Content-Length`. EC2's Query API reads such a body as empty, so every AWS call failed ("No action was supplied with this request"). Every provider request now goes out with its body buffered.
- **Proven: the booted URL.** A real Hetzner server's boot script called the booted URL about 60 seconds after create, and the row moved to `booted`. The URL carries no token; the handler refuses a query string. The deployment's request logs could not be read back through the CLI to check this a second way.
- **Proven: reconciliation by token.** A server made at the provider with a row's token, and that row left `unknown` (an imported row stood in for a create whose reply was lost), was found by its token on the next `tick`, moved to `created` with its provider id, and then deleted through `fleet.delete`.
- **Proven: the sweep keeps to its own fleet.** On Hetzner, a dry run reported a planted orphan server and orphan firewall as `wouldDelete`, and another fleet id's firewall as `otherFleet`. The live run deleted the two orphans and only reported the other fleet's firewall.

### Hetzner results (2026-12-10, hel1, cpx02)

**Proven:**

- **Create, boot and carrier.** A server created with a boot script, a declared firewall and a key set; the boot script ran and called the booted URL. The server, firewall, key, primary IP and snapshot all carry the fleet id and token in labels.
- **Cost.** The cost recorded at creation is the catalog's (`0.0080000000` EUR/hour, `4.9900000000` a month).
- **Power.** Reboot, off (a graceful shutdown) and on.
- **Snapshot.** A snapshot of the powered-off server became `available`, was read as such by `tick`, and was deleted.
- **Delete.** A server's own automatic primary IPs go with it.
- **Primary IP create.** It is accepted with `location` and no `assignee_type`.
- **Reserved IP.** The IP was bound at create, kept through the server's delete, and bound again by a second create. Deleted while its last server was still being torn down, it went without an error.
- **Firewall rules.** A `udp` rule with no ports is stored and echoed as `1-65535`.
- **Architecture.** It resolves from the base image's name (`ubuntu-24.04` on an x86 type).
- **Prices.** They keep one precision (ten decimals) across two syncs, which raised no change event. A sample matches Hetzner's price page:
  - the page's figures include a primary IPv4 at €0.50 a month (€0.0008 an hour);
  - `cpx02` is €4.99 in hel1, €5.99 in fsn1 and nbg1, and €7.49 in sin;
  - `cpx12` is €9.49 in hel1 and €11.49 in fsn1;
  - `cpx22` is €16.49 in hel1;
  - `cpx11` is €17.49 in ash;
  - the page shows each of these €0.50 higher, which is the IPv4.
- **Duplicate keys.** Hetzner refuses a public key a project already holds. The adapter reports this as a key already registered, "possibly under another fleet". One project per fleet, or a key per fleet.

**Not proven:**

- That `422 placement_error` is capacity: no capacity refusal could be provoked cheaply.
- That `423 locked` on a delete is retried: no lock was seen.
- That user data runs only for system images: no server was created from a snapshot.
- That deleting a firewall still applied elsewhere answers `422 resource_in_use`: the firewall was deleted after its servers.
- The IPv6 `/64`: not read back.

**Found:**

- **Automatic primary IPs.** Hetzner gives every server automatic primary IPs, IPv4 and IPv6, without labels. The reserved-IP listing includes them, so while any server exists the sweep reports its primary IPs as `unlabelled`. Nothing is deleted; it is only noise in the report.
- **No costs on IPs and images.** Reserved IP and snapshot rows record no cost: the catalog has no prices for them.
