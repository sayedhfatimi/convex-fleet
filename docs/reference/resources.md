# Resources

The methods that make, change and delete resources: servers, reserved IPs and images. Every method here is on `Fleet`; construct it as described in [Fleet client](fleet-client.md#fleet). Types are in [Types](types.md). Each one writes the register in the caller's transaction and queues the provider call on the provider's work pool, so it works from a mutation; the provider's answer lands on the row later.

## `createServer`

```ts
createServer(ctx: MutationCtx | ActionCtx, input: CreateServerInput): Promise<string>;
```

Registers a server and queues its create; returns the row's id at once, with the row `requested`. It works from a mutation or an action.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `input` ([`CreateServerInput`](types.md#createserverinput)), required:
  - `account` (`string`), optional. A declared account's id, for a create in one place. Give it with `location`, `serverType` and `image`, and no `region`.
  - `location` (`string`), optional. The provider's location code.
  - `serverType` (`string`), optional. The provider's server type.
  - `image` ([`ImageInput`](types.md#imageinput)), optional. A provider image id, a registered image's row id, or `{ base }`. Required for a create in one place; for a region create, every attempt uses it, and without it each candidate's own `image`.
  - `region` (`string`), optional. A declared region's name, instead of `account`, `location` and `serverType`.
  - `name` (`string`), required. Your name for the server; 1 to 26 lower-case letters, digits and hyphens where a provider carries the fleet id in the name.
  - `tenant` (`string`), optional. Stored on the row, for scoping and usage.
  - `bootParams` (`Record<string, Value>`), optional. Plain, non-secret data for the `bootScript` handle, stored on the row.
  - `reservedIp` (`string`), optional. A created reserved IP's row id: the create is pinned to its account and location (on GCP, any zone of the IP's region), and the IP is bound to the server.
  - `firewalls` (`string[]`), optional. Declared firewalls, by name.
  - `keySets` (`string[]`), optional. Declared key sets, by name.
  - `expiresAt` (`number`), optional. When the sweep deletes the server, in epoch milliseconds.
  - `protected` (`boolean`), optional. The row starts protected.
  - `cost` (`{ hourly?: string; monthly?: string; currency: string }`), optional. Your own price, recorded with source `"app"` where the catalog has none.

**Returns:** `Promise<string>`: the row's id. For a region create, the first attempt's id, which the methods that take an id follow to the latest attempt.

**Errors:**

- `NO_FLEET_ID`: the options have no fleet id.
- `VALIDATION`: the create can't be served as written: both or neither of a place and a region, an undeclared account, region, firewall or key set, a bad name or cost, a reserved IP that isn't `created` or that a live server holds, an image that isn't a created image row, a region candidate with no image for a create naming none, or a provider image id for a region spanning providers.
- `CAPABILITY`: the provider can't do what the create needs (a reserved IP, firewalls, outbound rules, denying all outbound, keys); `data.capability` names it. On a region create, the first passed-over candidate's error, when no candidate can take it.
- `PINNED`: the reserved IP or image rules out the place, or every candidate of the region.
- `NOT_CONFIGURED`: on a region create, the first passed-over candidate's error, when the last catalog sync found no credentials for its account and no candidate can take the create. A direct create on such an account is accepted, and its row fails with `NOT_CONFIGURED`.

**Behaviour:**

- The row is written with a fresh token before any provider call, and the resource is made carrying the fleet id and the token, so a lost reply is reconciled, never retried blindly.
- Declared firewalls and key sets are made in the account (or location) first, if they aren't there yet. A reserved IP is bound at create or once the server is ready, as the provider does it.
- The `bootScript` handle renders the script inside the create action, with a fresh single-use boot token.
- The row records the synced catalog's net price at creation, or `cost`, or an unknown cost.
- A region create tries the candidates in order, the next only on a capacity or quota refusal its adapter classifies (`failover.capacity`, `failover.quota`); each attempt is its own row.
- What the provider refuses lands on the row (`failed`, with `failure`) and in a `status` event.

**Example:**

```ts
/**
 * Starts a web server in the `eu` region: its candidates are tried in
 * order, the next only when one is out of capacity or quota. Returns the
 * id the app keeps; `fleet.get` follows it to the attempt that ran.
 */
export const launch = internalMutation({
  args: { name: v.string(), tenant: v.optional(v.string()), role: v.string() },
  returns: v.string(),
  handler: async (ctx, { name, tenant, role }): Promise<string> => {
    return await fleet.createServer(ctx, {
      region: "eu",
      name,
      tenant,
      firewalls: ["web"],
      keySets: ["ops"],
      bootParams: { role },
    });
  },
});
```

**See also:** [Servers](../servers.md), [Regions and failover](../regions-and-failover.md).

## `createReservedIp`

```ts
createReservedIp(ctx: MutationCtx | ActionCtx, input: CreateReservedIpInput): Promise<string>;
```

Registers a reserved IP and queues its create; returns its id. It works from a mutation or an action.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `input` ([`CreateReservedIpInput`](types.md#createreservedipinput)), required:
  - `account` (`string`), required. A declared account's id.
  - `location` (`string`), required. Where the address lives.
  - `name` (`string`), default `"reserved-ip"`. Its name, where the provider gives addresses one.
  - `tenant` (`string`), optional.
  - `protected` (`boolean`), optional.

**Returns:** `Promise<string>`: the row's id.

**Errors:**

- `NO_FLEET_ID`: the options have no fleet id.
- `VALIDATION`: an undeclared account, or a name the provider's carrier can't take.
- `CAPABILITY`: the provider has no reserved IPs.

**Behaviour:**

- Deleting the server it is bound to never deletes it: its row stays live, so the sweep leaves it alone, and a later create can bind it again.
- It has no expiry.

**Example:**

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

**See also:** [Reserved IPs](../reserved-ips.md).

## `snapshot`

```ts
snapshot(ctx: MutationCtx | ActionCtx, input: SnapshotInput): Promise<string>;
```

Snapshots a created server into an image, registered as its own row; returns the image's id, which `createServer({ image })` takes. It works from a mutation or an action.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `input` ([`SnapshotInput`](types.md#snapshotinput)), required:
  - `server` (`string`), required. The server's row id; it must be `created` or `booted`. A region create's first id is followed to its latest attempt.
  - `name` (`string`), required. The image's name.
  - `noReboot` (`boolean`), optional. Asks the provider not to reboot the server, where taking an image would (AWS).
  - `tenant` (`string`), optional. Defaults to the server's.
  - `protected` (`boolean`), optional.

**Returns:** `Promise<string>`: the image's row id.

**Errors:**

- `NO_FLEET_ID`: the options have no fleet id.
- `VALIDATION`: the id isn't a server, or the server isn't created.
- `CAPABILITY`: the provider has no images.
- `NOT_FOUND`: no row has that id.

**Example:**

```ts
/** A golden image of a configured server, registered as its own row. */
export const capture = internalMutation({
  args: { server: v.string() },
  returns: v.string(),
  handler: async (ctx, { server }): Promise<string> => {
    return await fleet.snapshot(ctx, {
      server,
      name: "golden",
      noReboot: true,
    });
  },
});
```

**See also:** [Images](../images.md#snapshots).

## `copy`

```ts
copy(ctx: MutationCtx | ActionCtx, input: { image: string; location: string }): Promise<string>;
```

Copies a registered image to another location, where the provider copies images; returns the id of the row that holds it there. It works from a mutation or an action.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `input` (`{ image: string; location: string }`), required:
  - `image` (`string`), required. A created image's row id.
  - `location` (`string`), required. Where to copy it.

**Returns:** `Promise<string>`: where a copy is a new image (AWS), a new row joined to the original by `group`; where a copy keeps the image's id (DigitalOcean), the original row, whose `pendingLocations` then lists the location until it is held. A location already held, or being copied to, returns its row at once.

**Errors:**

- `NO_FLEET_ID`: the options have no fleet id.
- `CAPABILITY`: the provider's images aren't copied (`data.capability` is `images.copy`).
- `VALIDATION`: the id isn't a created image.

**Example:**

```ts
/** Makes a regional image usable in another location, where the provider copies images. */
export const copyImage = internalMutation({
  args: { image: v.string(), location: v.string() },
  returns: v.string(),
  handler: async (ctx, { image, location }): Promise<string> => {
    return await fleet.copy(ctx, { image, location });
  },
});
```

**See also:** [Images](../images.md#copies).

## `delete`

```ts
delete(ctx: MutationCtx | ActionCtx, id: string): Promise<void>;
```

Deletes a resource, once its provider resource shows this deployment's fleet id. It works from a mutation or an action.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `id` (`string`), required. Any row's id; a region create's first id is followed to its latest attempt.

**Returns:** `Promise<void>`, once the delete is queued.

**Errors:**

- `NO_FLEET_ID`: the options have no fleet id.
- `PROTECTED`: the row is protected; `unprotect` it first.
- `VALIDATION`: a reserved IP a live server holds (`delete the server first`).
- `NOT_FOUND`: no row has that id.

**Behaviour:**

- The row moves to `deleting`, and the provider call reads the resource and checks its fleet id before it deletes. A resource carrying another fleet's id, or none it can prove, is never deleted: `deleteRefused`, and the row goes back to its previous status.
- A `requested` or `failed` row becomes `deleted` at once. A `creating` or `unknown` row is deleted as soon as its create lands.
- A delete the provider refuses for the moment is retried with backoff, up to eight attempts in all, then raises `deleteStuck`, and `tick` tries again every 15 minutes.
- A server's reserved IP is never deleted with it. The component never deletes a firewall or key it made: delete their rows with this.
- Where the kind carries no fleet id, the row's stored fleet id must equal the deployment's.

**Example:**

```ts
/** Deletes a server: the provider resource goes once it shows this deployment's fleet id. */
export const remove = internalMutation({
  args: { id: v.string() },
  returns: v.null(),
  handler: async (ctx, { id }): Promise<null> => {
    await fleet.delete(ctx, id);
    return null;
  },
});
```

**See also:** [Servers](../servers.md#deleting-a-server).

## `power`

```ts
power(ctx: MutationCtx | ActionCtx, id: string, action: "on" | "off" | "reboot"): Promise<void>;
```

Powers a server on or off, or reboots it. It works from a mutation or an action.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `id` (`string`), required. The server's row id; a region create's first id is followed to its latest attempt.
- `action` (`"on" | "off" | "reboot"`), required.

**Returns:** `Promise<void>`, once the call is queued.

**Errors:**

- `NO_FLEET_ID`: the options have no fleet id.
- `VALIDATION`: the row isn't a server, or isn't `created` or `booted` with a provider id (`only a created server can be powered`).
- `CAPABILITY`: the provider's servers have no power control.
- `NOT_FOUND`: no row has that id.

**Behaviour:**

- The provider call checks the server carries this deployment's fleet id first, so a deployment holding another's rows can't power its servers off.
- The row records the desired power state.

**Example:**

```ts
/** Reboots the caller's server; `CAPABILITY` where its provider has no power control. */
export const reboot = mutation({
  args: { id: v.string() },
  returns: v.null(),
  handler: async (ctx, { id }): Promise<null> => {
    if ((await mine(ctx, id)) === null) throw new ConvexError("no such server");
    await fleet.power(ctx, id, "reboot");
    return null;
  },
});
```

**See also:** [Servers](../servers.md#power).

## `protect`

```ts
protect(ctx: MutationCtx | ActionCtx, id: string): Promise<void>;
```

Protects a row: its `delete` throws `PROTECTED` until `unprotect`, and the sweep never deletes its resource. It works from a mutation or an action.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `id` (`string`), required. A live row's id; a region create's first id is followed to its latest attempt.

**Returns:** `Promise<void>`.

**Errors:**

- `VALIDATION`: the row is `deleting`, `deleted` or `failed` (`only a live resource can be protected`).
- `NOT_FOUND`: no row has that id.

**Example:**

```ts
/** Keeps a server out of every delete, the sweep's included, until `unprotect`. */
export const keep = internalMutation({
  args: { id: v.string() },
  returns: v.null(),
  handler: async (ctx, { id }): Promise<null> => {
    await fleet.protect(ctx, id);
    return null;
  },
});
```

**See also:** [Servers](../servers.md#protection), [Adoption](../adoption.md#protected-and-never-a-declarations).

## `unprotect`

```ts
unprotect(ctx: MutationCtx | ActionCtx, id: string): Promise<void>;
```

Lifts a row's protection; a delete is then a separate call. It works from a mutation or an action, on a row in any status.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `id` (`string`), required. The row's id; a region create's first id is followed to its latest attempt.

**Returns:** `Promise<void>`.

**Errors:**

- `NOT_FOUND`: no row has that id.

**See also:** [`protect`](#protect).
