# Firewalls and SSH keys

This page covers firewalls and SSH key sets: declared once by name, made in each provider account (or location) the first time a server there names them, kept to their declared rules, and never deleted while a row registers them.

## Declaring them

A firewall is a name and its rules; a key set is a name and its public keys:

```ts
  firewalls: [
    {
      name: "web",
      inbound: [
        { protocol: "tcp", ports: "22", sources: ["203.0.113.0/24"] },
        { protocol: "tcp", ports: "443", sources: ["0.0.0.0/0", "::/0"] },
      ],
    },
  ],
  keySets: [
    {
      name: "ops",
      publicKeys: [
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleOnlyExampleOnlyExampleOnly ops@example.com",
      ],
    },
  ],
```

- A rule ([`FirewallRule`](reference/types.md#firewallrule)) is a protocol (`tcp`, `udp` or `icmp`), the ports (`"22"`, or a range such as `"8000-8100"`; absent, every port) and its sources as CIDRs.
- `outbound` is optional, and means the same on every provider; on an outbound rule, the CIDRs are the destinations.
  - Omitted: the provider's default, all outbound traffic allowed.
  - `outbound: []`: all outbound traffic denied. Linode drops all outbound, AWS revokes the security group's default allow-all egress, DigitalOcean gets a firewall with no outbound rules, and GCP gets a deny-all egress rule. Hetzner allows all outbound when a firewall has no outbound rules, so it can't express this (`firewalls.denyAllOutbound` is `false`): a create there is refused at the call with `CAPABILITY "firewalls.outbound"` (`this provider can't serve this create: it can't deny all outbound`), before any write or request.
  - A list of rules: outbound traffic to those destinations only.
  - Vultr's firewall groups take no outbound side at all, so a firewall that declares `outbound` (rules or `[]`) can't be made on Vultr (`CAPABILITY "firewalls.outbound"`), and a region's Vultr candidates are skipped for a create that names it. A region's Hetzner candidates are skipped the same way for a create naming a firewall with `outbound: []`, and the create goes to the next candidate that can deny all outbound.
- Names must be unique among firewalls, and among key sets; the constructor refuses a duplicate.

## Made where they are needed

A server create names firewalls and key sets (`firewalls: ["web"]`, `keySets: ["ops"]`). Before the server create, the component makes each one in the server's account, or on AWS in its location (security groups and key pairs belong to a region), if it isn't there yet, and registers each provider object as a row of its own, grouped under the declared name. So a region create that fails over to another provider carries the same rules and keys there.

- A firewall is one provider object, kind `firewall`, `group` the declared name. On GCP it is a group of VPC firewall rules, still one row ([below](#gcp-rule-groups-and-inline-keys)).
- A key set is one provider object per public key, kind `sshKey`, `group` the set's name, named `<set>-<8 characters of the key's hash>`. On Linode and GCP keys go inline in the server create, so a key set makes no provider object and no row there.
- List a declaration's copies with [`list`](reference/register.md#list) by `group` and `kind`:

```ts
/** Every copy of the declared `web` firewall: one per account, or per location where firewalls are regional. */
export const webFirewalls = internalQuery({
  args: { paginationOpts: paginationOptsValidator },
  returns: vListResult,
  handler: async (ctx, { paginationOpts }): Promise<ListResult> => {
    return await fleet.list(ctx, {
      group: "web",
      kind: "firewall",
      paginationOpts,
    });
  },
});
```

How a firewall reaches a server is the adapter's business: named in the create on Hetzner, AWS, Vultr and Linode, and on DigitalOcean and GCP by a tag the firewall selects (a network tag on GCP), which the server is created with. An adapter of your own may attach firewalls after the create instead (`firewalls.attach: "afterCreate"`): an attach there that is refused, or whose retries run out, leaves the server `created` with `attach: <reason>` on its `failure`, and raises [`firewallAttachFailed`](events.md) naming the server. The server's reserved IP, if it attaches once the server is ready (`afterReady`), is still attached after it, as when the firewalls attach: its own failure raises `attachFailed` ([Reserved IPs](reserved-ips.md)), and its attach doesn't clear the firewalls' `failure`.

## Kept to the declared rules

Change a firewall's rules in the declarations and deploy: the next [`tick`](reference/background.md#tick) finds every copy made from an older declaration and updates its rules at the provider. An update the provider refuses is noted on the row's `failure` and retried with a growing pause, up to an hour apart, until it lands; a refusal more than two hours after the last starts the pause over. Declare the firewall back to the rules it already has and the refused update's `failure` goes once its pause is over (in a rollout another version may still be pushing those rules); a `failure` something else wrote, such as a refused delete's `FOREIGN`, stays, and so does an update's own `FOREIGN`. One that can never land, because the provider lacks what the declaration needs (a Hetzner firewall already made, then declared with `outbound: []`; a Vultr firewall then declared with `outbound`), is not sent at all: the row keeps its rules, its `failure` says why (`CAPABILITY: this provider can't deny all outbound (firewalls.outbound), …`), `tick` stops retrying it, and an [`updateRefused`](events.md#every-event) event is raised once. It is tried again only when the firewall's declaration changes: give it outbound rules again, or declare a new firewall. An adopted firewall's rules are never rewritten: they are its owner's ([Adoption](adoption.md)).

While two deployed versions of the app with different rules for one firewall both run (a rollout), each one's calls queue an update back to its own rules, so the rules flap until the old version stops calling. Finish a rollout before you judge a firewall's rules. If one version declares rules the provider can't take, its `updateRefused` is raised once, not on each of its calls; and while the other version's update is backing off a refusal (expired credentials, say), the row's `failure` keeps that refusal's reason until the update is due again, and the update keeps backing off, its count of refusals in a row included, even when the rules it can't take are first declared then.

## Never deleted while a row registers them

The component never deletes a firewall or key that a live row registers, even when its declaration is removed or a key leaves its set: a server elsewhere may still use it. The one exception is the [sweep](the-sweep.md): an object carrying this deployment's fleet id whose row `failed` or was `deleted` (say, a create whose reply was lost and that appeared after its row was given up on) is an orphan, and the sweep removes it once it is past the grace. Delete such a row yourself with [`delete`](reference/resources.md#delete), which deletes the provider object once it shows this deployment's fleet id. A firewall still attached to a server the fleet doesn't own is refused by Hetzner (`resource_in_use`): the delete is retried, then raises `deleteStuck`; detach the firewall from that server, or delete the server, and it lands.

## Deleted outside the fleet

A firewall or key deleted at the provider (by hand, or by another tool) leaves its row `created`, and every create naming it would be handed the dead id. The component notices it two ways, and acts only once the provider confirms the object is gone (a read of it by its id answers that there is none), never on a row made in the last minute, when a provider may not show it yet:

- **The sweep** finds it missing from a complete listing and reads it again ([The sweep](the-sweep.md#what-it-only-reports)); a dry run reads and moves nothing.
- **A server create the provider refuses as not found** looks up the firewalls and keys it named. That create still fails (a not-found never fails over); the next one goes through.

The row then goes `deleted` with no provider call: a `status` event (`created` → `deleted`), `failure` saying why (`missing: the provider no longer lists it`, or the create's `notFound: …`) and `observed.missing`. The next create that names the declaration makes a new object, as on first need. A firewall or key the declarations no longer name (a firewall removed, a key that left its set), adopted rows, other fleets' rows, and servers, reserved IPs and images are only reported, as before: nothing would make them again.

A firewall is also made again at once when live servers (`created` or `booted`) list the deleted one, and attached to each of them; each server's `firewalls` then lists the new row in place of the old. An attach that fails raises [`firewallAttachFailed`](events.md#every-event) naming the server, with `attach: <reason>` on its `failure`, and the server keeps the old row; on Linode, whose refusals carry no code to tell "already attached" apart, an attach repeated (retried after a lost reply, or queued twice) can raise a false one. A re-make that fails, or waits too long for another create making the same firewall, raises it on each of those servers, its reason starting `the firewall could not be made again: `; nothing retries them, and the app's next create makes the firewall afresh. A server whose create was in flight when the firewall went is re-attached once it is `created`. Key sets need no re-attach: keys matter only at create.

Which trigger applies depends on the provider:

| Provider     | A create naming a deleted firewall or key                                             | So the trigger is       |
| ------------ | ------------------------------------------------------------------------------------- | ----------------------- |
| Hetzner      | a key: refused as not found (`not_found`, seen by an adopter); a firewall: unverified | the create or the sweep |
| AWS          | refused as not found (`InvalidGroup.NotFound`, `InvalidKeyPair.NotFound`)             | the create or the sweep |
| DigitalOcean | a firewall: refused as not found (the create reads it first); a key: unverified       | the create or the sweep |
| Vultr        | unverified (a `400` is classed `validation`)                                          | the sweep               |
| Linode       | unverified (a `400` is classed `validation`); keys go inline                          | the sweep               |
| GCP          | never refused: a firewall is a network tag the create sets anyway, and keys go inline | the sweep alone         |

On Hetzner and AWS a firewall can't be deleted while applied to a server (`resource_in_use`, `DependencyViolation`), so there one that went missing had no servers or was detached first; the re-attach matters most on GCP and DigitalOcean, where a server made meanwhile carries a tag nothing selects until it is re-attached.

## GCP rule groups and inline keys

A VPC firewall rule on GCP has one direction, one set of address ranges and a priority, and applies to every instance carrying one of its network tags. So a declared firewall is made as a group of rules, all targeting one network tag, the group's selector `convex-fleet-fw-<row token>`, which is also the firewall row's provider id, on the account's network (`default`, or the one its `gcp` field names). A server carries the selector tags of the firewalls it names from its create. The group holds:

- an allow rule at priority 1000 for each declared inbound rule and address family (a rule's IPv4 and IPv6 sources go in separate rules), and a deny-all ingress rule per family at priority 65000;
- with `outbound` rules, an allow at 1000 for each rule and family, and a deny-all egress per family at 65000; with `outbound: []`, the deny-all egress only; with `outbound` omitted, an explicit allow-all egress per family at 1000. So two firewalls on one server allow the union of what each allows: one's deny-all at 65000 never overrides the other's allows at 1000. The allow-all egress at 1000 also outranks any egress deny rule of your own at a lower priority (1001 to 65534) that targets every instance: declare `outbound` rules where such a rule must hold for fleet servers.

What that means for a server:

- **The `default` network's own rules are overridden.** It ships `default-allow-ssh`, `default-allow-rdp`, `default-allow-icmp` and `default-allow-internal` at priority 65534 for every instance. A server behind a fleet firewall meets the group's deny-all ingress at 65000 first, so only what the firewall declares gets in. That includes `default-allow-internal`: servers behind a fleet firewall can't reach each other on their internal addresses unless a declared inbound rule allows it (a rule with source `10.128.0.0/9`, the `default` network's ranges, say).
- **A server with no fleet firewall is open.** The `default` network's rules apply to it as they stand, so while the project keeps `default-allow-ssh` it takes SSH from anywhere. Name a firewall in every GCP server create.
- **On a network of your own, its own rules apply.** A custom-mode network has no `default-allow-*` rules, so a server there with no fleet firewall takes only what the network's own rules allow (nothing, on a new one: VPC networks deny ingress by default). An auto-mode network you made may have rules like the `default` network's.
- **A rule group stays on the network it was made on.** Changing an account's `gcp.network` moves nothing: existing servers and groups stay on the old network, and a rule newly declared for an existing group is made on the new one, splitting the group across two networks. Declare a new account for a new network.
- **A group is not made at once.** Its rules are made one by one, the deny-all rules first and the allows after, so a group cut short fails closed: it denies what it hasn't yet allowed. A create that fails deletes the rules it made; if that fails too, the row goes `unknown`, reconciliation finds the rules by token, and the sweep removes an orphan's. An update syncs the group to the declaration rule by rule, patching, adding and deleting rules, so while it runs a server may have a few more or fewer allows than either declaration.
- **Each group uses several rules of the project's firewall-rule quota**: four (the deny-all or allow-all rules), plus one for each declared rule and address family among its sources. The catalog's limits show the quota (`FIREWALLS`).
- **Rules have no labels.** Each rule's description ends in the fleet id and the row's token, and the group carries them only when every one of its rules agrees.

SSH keys go inline as well: the server create puts each key of its key sets in the instance's `ssh-keys` metadata as a line for the user `fleet`, so log in as `fleet`. A key set makes no provider object and no row. Two GCP settings change who can log in:

- **Project-wide keys apply too.** Keys in the project's own `ssh-keys` metadata also log in to every fleet server, since the adapter doesn't set `block-project-ssh-keys`.
- **OS Login ignores metadata keys.** Where OS Login is enabled (`enable-oslogin` in the project's or the instance's metadata), a key set's keys don't log in at all; access goes through OS Login's IAM roles instead.

## Provider limits

- **Vultr and Linode take one firewall per server.** A create naming more than one fails with `VALIDATION`.
- **AWS takes one key pair per instance.** A key set of more than one key fails an AWS create with `VALIDATION`; declare a one-key set for AWS.
- **Hetzner names and key fingerprints are unique per project.** Two fleets (dev and prod) in one Hetzner project can't register the same public key: the second is refused with `VALIDATION`. Use one Hetzner project per fleet, or a distinct key per fleet.
- **DigitalOcean refuses the same public key twice in one account.** Two fleets (dev and prod) sharing a DigitalOcean account can't both register one public key: the second fleet's create is refused with `VALIDATION`. Use one DigitalOcean account (or team) per fleet, or a distinct key per fleet.
- **Names carry the fleet id on some providers** (Hetzner's firewall and key names, Vultr's key names and firewall descriptions, DigitalOcean's firewall and key names, GCP's firewall rule descriptions), so keep firewall names to 1 to 26 lower-case letters, digits and hyphens, and key-set names to 17, to leave room for the key's hash.
