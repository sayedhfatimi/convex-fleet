# Reserved IPs

This page covers reserved IPs: addresses that live independently of servers, so one can outlive its server and be bound to the next. It shows how each provider binds one, how an IP pins a create, and the sleep and wake pattern built on them.

## Creating one

[`createReservedIp`](reference/resources.md#createreservedip) registers an address in an account and a location, and queues its create:

```ts
/** A customer's address. It outlives any server it is bound to. */
export const reserveAddress = internalMutation({
  args: { tenant: v.string() },
  returns: v.string(),
  handler: async (ctx, { tenant }): Promise<string> => {
    return await fleet.createReservedIp(ctx, {
      account: "hetzner-main",
      location: "fsn1",
      name: "customer-ip",
      tenant,
    });
  },
});
```

The row is `created` once the provider has allocated the address, and its `ip` field holds it. Its `name` defaults to `"reserved-ip"`; where a provider carries the fleet id at the end of the IP's name (Vultr's label, GCP's address name) it must be 1 to 26 lower-case letters, digits and hyphens, and on GCP it must start with a letter. A reserved IP has no expiry and is never deleted with a server.

## Binding one to a server

Name the IP's row id in [`createServer`](reference/resources.md#createserver) as `reservedIp`. How it is bound is the adapter's business:

- **At create** on Hetzner (a primary IP in the create's `public_net`), Linode (the address in the create's `ipv4`) and GCP (the address as the instance's external `natIP`).
- **Once the server is ready** on AWS (an Elastic IP associated once the instance has left `pending`), Vultr (attached once the instance is `active`) and DigitalOcean (assigned with an action once the droplet is up).

An attach that fails is retried with backoff; one whose retries run out leaves the server `created` without the address and raises `attachFailed`, naming the IP's row and the reason ([Events](events.md)). The IP's row shows `observed.state` `"attached"` or `"unattached"`.

## An IP pins a create

A reserved IP lives in one account and one location, so a create that names one is pinned there:

- a direct create must name the IP's account and location (`PINNED` otherwise);
- a region create tries only the candidates in the IP's account and location, and never fails over: a capacity refusal there is final, not even moved to another server type in the same location ([Regions and failover](regions-and-failover.md#what-pins-a-create)). GCP is the exception: there the pin is the IP's region, and a region create fails over within it ([below](#gcp-regional-addresses-pinned-to-a-region));
- an IP a live server already holds is refused with `VALIDATION`.

### GCP: regional addresses, pinned to a region

On GCP a reserved IP is a regional static external address, made in the region of the zone you name as its `location` (`us-central1-a` makes it in `us-central1`), and its provider id is `<region>/<name>`. Any zone of that region can take it, so the pin is the region, since 0.3.0:

- a direct create naming it may go to any zone of its region (a zone of another region is `PINNED`);
- a region create tries only the candidates in the IP's account and region, and a capacity or quota refusal fails over to the next of those, whether another server type in the same zone or another zone of the region. A candidate in another region is never tried, and an IP another live server holds by the time of the failover ends the chain;
- the row keeps the location it was made with; nothing is rewritten.

An address listed by the sweep or by [adoption](adoption.md#on-gcp) reports its region as its location. An **adopted** GCP address passes the pin, but it still can't be bound: its name can't take this fleet's id (`noCarrier`), and the fleet binds only an address it can prove is its own. A create naming one writes its row, which then fails with `FOREIGN` (`this reservedIp does not carry this fleet's id; not attached`), and no instance is made. Make the addresses the fleet should bind with `createReservedIp`.

Only external regional addresses are reserved IPs: internal addresses (subnet, load-balancer and peering reservations) and global ones are never listed.

A GCP server's delete finishes only once Google has deleted the instance, which took about 25 seconds in the live test: until then the instance holds its address, and binding the address to a new server is refused (`Invalid resource usage: … is already in-use`). So a server row reads `deleted` only when its address is free to bind again.

## Keeping an address

Deleting a server never deletes its reserved IP. The IP's row stays `created` (live), observed `"unattached"`, and the sweep leaves a live row's resource alone, so the address is kept until the app deletes it:

```ts
/** Sleep: the server goes; its reserved IP's row stays live, so the sweep leaves the IP alone. */
export const sleep = internalMutation({
  args: { server: v.string() },
  returns: v.null(),
  handler: async (ctx, { server }): Promise<null> => {
    await fleet.delete(ctx, server);
    return null;
  },
});
```

Binding it to a new server is a create naming it. The pin keeps the new server in the IP's place, and a new server pays the provider's current price, which its row records. A reserved IP freed by a delete can take up to about 30 s to rebind (Vultr was seen holding one for up to about two minutes). Where the IP attaches once the server is ready (AWS, Vultr, DigitalOcean), convex-fleet retries the attach until it is free. Where it is bound in the create (Hetzner, Linode, GCP), the live tests saw it free within about 25 s on Hetzner and Linode, and a create sent sooner wasn't tried ([Verified live](verified-live.md)):

```ts
/**
 * Wake: a new server on the same address. The IP pins the create to its
 * account and location, so of the `eu` region's candidates only those in
 * that place are tried, and a capacity refusal there is final.
 */
export const wake = internalMutation({
  args: { ip: v.string(), tenant: v.string() },
  returns: v.string(),
  handler: async (ctx, { ip, tenant }): Promise<string> => {
    return await fleet.createServer(ctx, {
      region: "eu",
      name: "customer-box",
      tenant,
      reservedIp: ip,
      firewalls: ["web"],
    });
  },
});
```

Deleting an IP that a live server still holds is refused with `VALIDATION` (`delete the server first`): releasing it would take the address from the server.

## Where an IP can't carry the fleet id

DigitalOcean's reserved IPs have no labels, tags, name or description, and Linode's are declared the same way: their tags were kept and found live, but the adapter doesn't read them yet (`carriers.reservedIp` is not enabled; [Verified live](verified-live.md#linode-results-gb-lon-g6-nanode-1)). On those two (`carriers.reservedIp: "none"`):

- the sweep only reports an unattached IP with no row (`carrierNone`), and never deletes one, even an expired or failed row's;
- a direct delete is allowed only when the row's stored fleet id equals the deployment's, so an imported row can't delete another deployment's address;
- a create whose reply was lost can't be found by its token, so its row is `failed` as `unverifiable` rather than `unknown`. Check the provider's console for an address the create may have made.

See [Providers](providers/README.md) for every provider's carriers.
