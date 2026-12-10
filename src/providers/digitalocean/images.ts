import {
  isProviderCallError,
  ProviderCallError,
} from "../../shared/classify.js";
import {
  nameWithCarrier,
  parseCarrier,
  TAG_TOKEN_PREFIX,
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
import { dropEmptyTags } from "./tags.js";

/**
 * Droplet snapshots, carrying the carrier in their name. A snapshot is
 * regional: it is held in each region of its `regions`. An image's
 * location is the region asked about, and a region it isn't held in reads
 * as absent.
 *
 * `copy` is `sameObject`: a `transfer` image action adds a region to the
 * same image (same id, same name), so the component keeps one row and
 * lists the regions in `locations`. `delete` stays whole-image.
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
  if (img.regions) out.locations = [...img.regions];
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

/**
 * One page of the account's own images (`?private=true`), unfiltered:
 * callers keep the droplet snapshots after paging, so the paging's
 * full-page check sees the page as the API sent it.
 */
function privatePage(
  ctx: AdapterContext,
  cursor?: string,
): Promise<Page<RawImage>> {
  return listPage<RawImage>(ctx, "/images", "images", cursor, {
    private: "true",
  });
}

const isSnapshot = (i: RawImage) => i.type === "snapshot";

type RawAction = { type?: string; status?: string; region_slug?: string };

/**
 * Whether the image has a `transfer` action into `to` still in progress
 * (`GET /v2/images/{id}/actions`, its first page). The
 * documented transfer reply names its destination as `region_slug`;
 * that an in-progress transfer is listed there is UNVERIFIED (Task 19).
 */
async function transferring(
  ctx: AdapterContext,
  n: number,
  to: string,
): Promise<boolean> {
  const page = await listPage<RawAction>(
    ctx,
    `/images/${n}/actions`,
    "actions",
  );
  return page.items.some(
    (a) =>
      a.type === "transfer" &&
      a.status === "in-progress" &&
      a.region_slug === to,
  );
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

  async get(ctx: AdapterContext, id: string, location?: string) {
    const got = await orNull(getRaw(ctx, String(numericId(id, "image"))));
    if (got === null) return null;
    if (location !== undefined && !heldIn(got.image, location)) return null;
    return toImage(got.image, location);
  },

  async list(ctx: AdapterContext, f: ListFilter): Promise<Page<ProviderImage>> {
    const page = await privatePage(ctx, f.cursor);
    const items = page.items
      .filter(isSnapshot)
      .filter((i) => f.location === undefined || heldIn(i, f.location))
      .map((i) => toImage(i, f.location));
    return { ...page, items };
  },

  async findByToken(ctx: AdapterContext, token: string, location?: string) {
    const all = await allPages(
      ctx,
      FIND_CAP,
      (cursor) => privatePage(ctx, cursor),
      { complete: "GET /images by token" },
    );
    const hit = all.find(
      (i) =>
        isSnapshot(i) &&
        parseCarrier(i.name)?.token === token &&
        (location === undefined || heldIn(i, location)),
    );
    return hit === undefined ? null : toImage(hit, location);
  },

  /**
   * Deletes the whole image (`DELETE /v2/images/{id}`). With a location,
   * only where the image is held there: a region it isn't held in has
   * nothing of this row's to delete. Never a region-only delete: the
   * snapshot's original region refuses one with a 422.
   */
  /** Deletes the image, then its token tag once nothing carries it. */
  async delete(ctx: AdapterContext, id: string, location?: string) {
    const n = numericId(id, "image");
    const got = await orNull(getRaw(ctx, String(n)));
    if (
      location !== undefined &&
      got !== null &&
      !heldIn(got.image, location)
    ) {
      return;
    }
    await api(ctx, "DELETE", `/images/${n}`);
    await dropEmptyTags(ctx, got?.image.tags ?? [], TAG_TOKEN_PREFIX);
  },

  /**
   * Reads the image, then, only if it does not hold `to`, runs
   * `POST /v2/images/{id}/actions` `{ type: "transfer", region }`. Returns
   * the same id with `to` added to its `locations`, `pending` until the
   * asynchronous transfer lands (`get(id, to)` answers once it does). An
   * image that already holds `to` is returned as it is, with no request:
   * a retried copy never repeats a transfer. `from` is not checked.
   */
  async copy(ctx: AdapterContext, i: CopyImageInput): Promise<ProviderImage> {
    const n = numericId(i.imageId, "image");
    const { image } = await getRaw(ctx, String(n));
    const out = toImage(image, i.to);
    if (heldIn(image, i.to)) return out;
    try {
      await api(ctx, "POST", `/images/${n}/actions`, {
        body: { type: "transfer", region: i.to },
      });
    } catch (e) {
      // A transfer accepted before a lost reply (a 5xx) is POSTed again by
      // the retry, and DigitalOcean refuses the repeat with a 422. So a 422
      // is checked: the image held there now, or a transfer there still in
      // progress, is the copy's outcome; anything else is the refusal.
      if (!(isProviderCallError(e) && e.status === 422)) throw e;
      const again = (await getRaw(ctx, String(n))).image;
      if (heldIn(again, i.to)) return toImage(again, i.to);
      if (!(await transferring(ctx, n, i.to))) throw e;
    }
    out.locations = [...(image.regions ?? []), i.to];
    out.state = "pending";
    return out;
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
