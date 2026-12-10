import { ProviderCallError } from "../../shared/classify.js";
import {
  carrierToken,
  nameWithCarrier,
  parseCarrier,
} from "../../shared/tokens.js";
import { FleetError } from "../../shared/types.js";
import type {
  AdapterContext,
  CopyImageInput,
  FleetAdapter,
  ImageState,
  ListFilter,
  Page,
  ProviderImage,
  SnapshotInput,
} from "../types.js";
import { SNAPSHOT_PENDING } from "./errors.js";
import {
  allPages,
  api,
  listPage,
  numericId,
  orNull,
  seg,
  timeOf,
} from "./http.js";

/**
 * Droplet snapshots, carrying the carrier in their name. A snapshot is
 * regional: it is held in each region of its `regions`, and a transfer
 * adds a region to the same image (same id, same name). So an image's
 * location is the region asked about, and a region it isn't held in reads
 * as absent.
 */
const FIND_CAP = 10;

type RawImage = {
  id: number;
  name: string;
  type?: string;
  regions?: string[] | null;
  created_at?: string;
  status?: string;
  tags?: string[] | null;
};

/** The image model's status enum: `NEW`, `available`, `pending`, `deleted`, `retired`. */
function stateOf(status: string | undefined): ImageState {
  if (status === "available") return "available";
  if (status === "pending" || status === "NEW") return "pending";
  return "other";
}

function toImage(img: RawImage, location?: string): ProviderImage {
  const out: ProviderImage = {
    providerId: String(img.id),
    name: img.name,
    state: stateOf(img.status),
    carrier: parseCarrier(img.name),
    tags: [...(img.tags ?? [])],
  };
  const where = location ?? img.regions?.[0];
  if (where !== undefined) out.location = where;
  const createdAt = timeOf(img.created_at);
  if (createdAt !== undefined) out.createdAt = createdAt;
  return out;
}

const heldIn = (img: RawImage, location: string) =>
  (img.regions ?? []).includes(location);

function getRaw(
  ctx: AdapterContext,
  ref: string,
): Promise<{ image: RawImage }> {
  return api(ctx, "GET", `/images/${seg(ref)}`);
}

/** The account's own images (`?private=true`) that are droplet snapshots. */
async function snapshotsPage(
  ctx: AdapterContext,
  cursor?: string,
): Promise<Page<RawImage>> {
  const page = await listPage<RawImage>(ctx, "/images", "images", cursor, {
    private: "true",
  });
  return { ...page, items: page.items.filter((i) => i.type === "snapshot") };
}

export const images: NonNullable<FleetAdapter["images"]> = {
  /**
   * `POST /v2/droplets/{id}/actions` `{ type: "snapshot", name }`. The
   * reply is the action, not the image, and DigitalOcean lists a snapshot
   * only once it completes, so its id can't be known here. Once the action
   * is accepted this throws `snapshot_pending` (status 0, `transient`): the
   * row is left `unknown` and reconciliation finds the image by the token
   * in its name. A live snapshot doesn't power the droplet off or reboot
   * it, so `noReboot` changes nothing.
   */
  async snapshot(
    ctx: AdapterContext,
    i: SnapshotInput,
  ): Promise<ProviderImage> {
    const name = nameWithCarrier(i.name, i.fleetId, i.token);
    await api(
      ctx,
      "POST",
      `/droplets/${numericId(i.serverId, "droplet")}/actions`,
      {
        body: { type: "snapshot", name },
      },
    );
    throw new ProviderCallError({
      status: 0,
      code: SNAPSHOT_PENDING,
      message:
        "the snapshot was accepted; its image id is known only once it completes, so it is found by token",
    });
  },

  /**
   * `POST /v2/images/{id}/actions` `{ type: "transfer", region }`: the
   * same image (id and name, so the original's carrier) gains a region.
   */
  async copy(ctx: AdapterContext, i: CopyImageInput) {
    carrierToken(i.fleetId, i.token);
    const { image } = await getRaw(ctx, String(numericId(i.imageId, "image")));
    await api(ctx, "POST", `/images/${image.id}/actions`, {
      body: { type: "transfer", region: i.to },
    });
    return { ...toImage(image, i.to), state: "pending" };
  },

  async get(ctx: AdapterContext, id: string, location?: string) {
    const got = await orNull(getRaw(ctx, String(numericId(id, "image"))));
    if (got === null) return null;
    if (location !== undefined && !heldIn(got.image, location)) return null;
    return toImage(got.image, location);
  },

  async list(ctx: AdapterContext, f: ListFilter): Promise<Page<ProviderImage>> {
    const page = await snapshotsPage(ctx, f.cursor);
    const items = page.items
      .filter((i) => f.location === undefined || heldIn(i, f.location))
      .map((i) => toImage(i, f.location));
    return { ...page, items };
  },

  async findByToken(ctx: AdapterContext, token: string, location?: string) {
    const all = await allPages(ctx, FIND_CAP, (cursor) =>
      snapshotsPage(ctx, cursor),
    );
    const hit = all.find(
      (i) =>
        parseCarrier(i.name)?.token === token &&
        (location === undefined || heldIn(i, location)),
    );
    return hit === undefined ? null : toImage(hit, location);
  },

  /**
   * With a location, deletes only that region's copy where the image is
   * held in others too (`DELETE /v2/snapshots/{id}/regions/{region}`; the
   * original region's copy can't go alone, a 422); a region it isn't held
   * in has nothing to delete. Otherwise deletes the image everywhere.
   */
  async delete(ctx: AdapterContext, id: string, location?: string) {
    const n = numericId(id, "image");
    if (location !== undefined) {
      const got = await orNull(getRaw(ctx, String(n)));
      if (got !== null) {
        if (!heldIn(got.image, location)) return;
        if ((got.image.regions ?? []).length > 1) {
          await api(ctx, "DELETE", `/snapshots/${n}/regions/${seg(location)}`);
          return;
        }
      }
    }
    await api(ctx, "DELETE", `/images/${n}`);
  },

  /** A public image by slug (or id), where it is offered in `location`. */
  async resolveBase(ctx: AdapterContext, ref: string, location: string) {
    const { image } = await getRaw(ctx, ref);
    if (!heldIn(image, location)) {
      throw new FleetError(
        "VALIDATION",
        `the image ${ref} is not offered in ${location}`,
      );
    }
    return String(image.id);
  },
};
