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
  - `outbound: []`: all outbound traffic denied. Linode drops all outbound, AWS revokes the security group's default allow-all egress, and DigitalOcean gets a firewall with no outbound rules. Hetzner allows all outbound when a firewall has no outbound rules, so it can't express this (`firewalls.denyAllOutbound` is `false`): a create there is refused at the call with `CAPABILITY "firewalls.outbound"` (`this provider can't serve this create: it can't deny all outbound`), before any write or request.
  - A list of rules: outbound traffic to those destinations only.
  - Vultr's firewall groups take no outbound side at all, so a firewall that declares `outbound` (rules or `[]`) can't be made on Vultr (`CAPABILITY "firewalls.outbound"`), and a region's Vultr candidates are skipped for a create that names it. A region's Hetzner candidates are skipped the same way for a create naming a firewall with `outbound: []`, and the create goes to the next candidate that can deny all outbound.
- Names must be unique among firewalls, and among key sets; the constructor refuses a duplicate.

## Made where they are needed

A server create names firewalls and key sets (`firewalls: ["web"]`, `keySets: ["ops"]`). Before the server create, the component makes each one in the server's account, or on AWS in its location (security groups and key pairs belong to a region), if it isn't there yet, and registers each provider object as a row of its own, grouped under the declared name. So a region create that fails over to another provider carries the same rules and keys there.

- A firewall is one provider object, kind `firewall`, `group` the declared name.
- A key set is one provider object per public key, kind `sshKey`, `group` the set's name, named `<set>-<8 characters of the key's hash>`. On Linode keys go inline in the server create, so a key set makes no provider object and no row there.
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

How a firewall reaches a server is the adapter's business: named in the create on Hetzner, AWS, Vultr and Linode, and on DigitalOcean by a tag the firewall selects, which the server is created with.

## Kept to the declared rules

Change a firewall's rules in the declarations and deploy: the next [`tick`](reference/background.md#tick) finds every copy made from an older declaration and updates its rules at the provider. An update the provider refuses is noted on the row's `failure` and retried with a growing pause, up to an hour apart, until it lands. One that can never land, because the provider lacks what the declaration needs (a Hetzner firewall already made, then declared with `outbound: []`; a Vultr firewall then declared with `outbound`), is not sent at all: the row keeps its rules, its `failure` says why (`CAPABILITY: this provider can't deny all outbound (firewalls.outbound), …`), `tick` stops retrying it, and an [`updateRefused`](events.md#every-event) event is raised once. It is tried again only when the firewall's declaration changes: give it outbound rules again, or declare a new firewall. An adopted firewall's rules are never rewritten: they are its owner's ([Adoption](adoption.md)).

While two deployed versions of the app with different rules for one firewall both run (a rollout), each one's calls queue an update back to its own rules, so the rules flap until the old version stops calling. Finish a rollout before you judge a firewall's rules. If one version declares rules the provider can't take, its `updateRefused` is raised once, not on each of its calls.

## Never deleted while a row registers them

The component never deletes a firewall or key that a live row registers, even when its declaration is removed or a key leaves its set: a server elsewhere may still use it. The one exception is the [sweep](the-sweep.md): an object carrying this deployment's fleet id whose row `failed` or was `deleted` (say, a create whose reply was lost and that appeared after its row was given up on) is an orphan, and the sweep removes it once it is past the grace. Delete such a row yourself with [`delete`](reference/resources.md#delete), which deletes the provider object once it shows this deployment's fleet id. A firewall still attached to a server the fleet doesn't own is refused by Hetzner (`resource_in_use`): the delete is retried, then raises `deleteStuck`; detach the firewall from that server, or delete the server, and it lands.

A `created` firewall or key row whose provider object was deleted outside the fleet is still reused, and the next server create that names it fails at the provider. Delete the row, and the next create makes a new object.

## Provider limits

- **Vultr and Linode take one firewall per server.** A create naming more than one fails with `VALIDATION`.
- **AWS takes one key pair per instance.** A key set of more than one key fails an AWS create with `VALIDATION`; declare a one-key set for AWS.
- **Hetzner names and key fingerprints are unique per project.** Two fleets (dev and prod) in one Hetzner project can't register the same public key: the second is refused with `VALIDATION`. Use one Hetzner project per fleet, or a distinct key per fleet.
- **DigitalOcean refuses the same public key twice in one account.** Two fleets (dev and prod) sharing a DigitalOcean account can't both register one public key: the second fleet's create is refused with `VALIDATION`. Use one DigitalOcean account (or team) per fleet, or a distinct key per fleet.
- **Names carry the fleet id on some providers** (Hetzner's firewall and key names, Vultr's key names and firewall descriptions, DigitalOcean's firewall and key names), so keep firewall names to 1 to 26 lower-case letters, digits and hyphens, and key-set names to 17, to leave room for the key's hash.
