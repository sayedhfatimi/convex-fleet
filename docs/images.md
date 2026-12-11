# Images

This page covers images: snapshots of a server, copies to other locations, the provider base images a create can name, and how an image pins the creates that use it. Images bill while they sit, so they are rows in the register like everything else.

## Snapshots

[`snapshot`](reference/resources.md#snapshot) takes a `created` server's row id and a name, registers the image as a row of its own, and queues the provider call:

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

- On AWS, taking an image reboots the instance unless you pass `noReboot: true` (`images.snapshotReboots`). Hetzner, Vultr, Linode, DigitalOcean and GCP don't reboot it; Hetzner recommends shutting a server down first for a consistent disk. GCP images the boot disk of a running server with `forceCreate`, so the image is crash-consistent, as if the power had been cut: power the server off first for a clean image.
- The image's row is `created` once the provider has accepted it; its `observed.state` is the provider's (`pending`, then `available`). [`tick`](reference/background.md#tick) reads a pending image every minute until it is available.
- On DigitalOcean a snapshot is taken in the background and the image is listed only once it completes, so its row is `unknown` until `tick` finds the image by its token, however many hours a large disk takes. An image row is given up on (`failed`) only after 24 hours (or `sweep.grace`, if that is longer). If the image appears after that, the sweep reports it (`late`) and never deletes it: its row failed because the provider was slow, not because it refused the snapshot. To quiet a `late` image, [adopt](adoption.md) it to keep it, or delete it at the provider.
- The image's tenant defaults to the server's.

## Creating from an image

`createServer({ image })` takes three kinds of image:

- **A registered image's row id**, from `snapshot` or `copy`:

```ts
/**
 * A server from that image. The image's row id pins the create to the
 * image's account, and where images are regional, to the locations that
 * hold it, so only matching candidates of the region are tried.
 */
export const fromImage = internalMutation({
  args: { image: v.string() },
  returns: v.string(),
  handler: async (ctx, { image }): Promise<string> => {
    return await fleet.createServer(ctx, {
      region: "eu",
      image,
      name: "from-golden",
    });
  },
});
```

- **A provider image id**, used as given (on GCP, an image's name in the project, or another project's image as `projects/<project>/global/images/<name>`). A region create whose candidates span providers refuses one (`VALIDATION`): an id means nothing to the other provider.
- **`{ base: "…" }`, a provider base image**, resolved in the create's location: see [below](#base-images).

## An image pins a create

A registered image pins a create to the image's account. Where the provider's images are regional (AWS AMIs and DigitalOcean snapshots, `images.regional`), it also pins the create to the locations that hold the image. Hetzner, Vultr, Linode and GCP images work in any location of their account (GCP's are global to the project).

- A direct create in a place the image rules out is refused with `PINNED`.
- A region create tries only the candidates the image allows ([Regions and failover](regions-and-failover.md#what-pins-a-create)).
- An image counts in a location only once it is `available` there: a create where it is still pending is refused (`PINNED`, "not available … yet"), and a region create passes over that candidate.

## Copies

Where the provider copies images to another location, [`copy`](reference/resources.md#copy) does, and the original's id then reaches that location in `createServer({ image })`:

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

- On AWS a copy is a new image with its own id (`images.copy: "newObject"`): `copy` returns a new row, joined to the original by `group` (the first image's row id), in its own location.
- On DigitalOcean a transfer adds a location to the same image id (`"sameObject"`): `copy` returns the original row, whose `imageLocations` lists where the image is held and `pendingLocations` where it is still being transferred. A transfer not held after an hour of reads is given up, with the reason on the row's `failure`.
- Hetzner, Vultr, Linode and GCP images aren't copied (`CAPABILITY "images.copy"`): they are usable in every location of their account already.

List an image and its copies with [`list`](reference/register.md#list) by `group` and `kind: "image"`.

## Base images

`{ base }` names a provider's public image, resolved by the adapter in the create's location:

- **Hetzner:** a system image's name, such as `ubuntu-24.04`.
- **AWS:** `ubuntu-22.04` or `ubuntu-24.04`, optionally `:arm` or `:x86` (x86 by default): Canonical's newest AMI for it in the region.
- **Vultr:** an operating system's id or name, as Vultr lists them.
- **Linode:** an image id, with or without its `linode/` prefix.
- **DigitalOcean:** an image's slug or id, offered in the location.
- **GCP:** `<project>/<family>`, such as `debian-cloud/debian-12` or `ubuntu-os-cloud/ubuntu-2404-lts-amd64`: the family's current image, from `images.getFromFamily`. Families are global, so the location plays no part.

A region candidate's `image` is a base reference too, used when the create names no image of its own. The hourly catalog sync resolves every candidate's base image ahead of time and keeps the answer for an hour, so creates rarely wait on the lookup. A reference one candidate's provider can't resolve fails that attempt; it doesn't fail over.

## Deleting an image

[`delete`](reference/resources.md#delete) an image's row as any other. On AWS the AMI is deregistered together with its snapshots, which would otherwise keep billing. On DigitalOcean the image is deleted in every location that holds it. Hetzner takes a boot script only for servers created from its system images, so a server created from a snapshot there may never run its script and raise `bootMissed` ([Boot scripts](boot-scripts.md#provider-limits)).
