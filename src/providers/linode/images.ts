import { FleetError } from "../../shared/types.js";
import type { FleetAdapter, ImageState, ProviderImage } from "../types.js";
import {
  call,
  carrierTags,
  getOrNull,
  imageSegments,
  listAll,
  listPage,
  numericId,
  parseTime,
  tagCarrier,
  tokenFilter,
  withCarrier,
} from "./http.js";
import { dropEmptyTags } from "./tags.js";

/**
 * Private images (`/images`), captured from a Linode's disk. They are
 * account-wide (not regional), cannot be copied, and capturing does not
 * reboot. The carrier is in `tags`.
 */
type Image = {
  id: string;
  label: string;
  status: string;
  is_public?: boolean;
  tags?: string[];
  created?: string;
};

type Disk = { id: number; filesystem: string };

const STATE: Readonly<Record<string, ImageState>> = {
  available: "available",
  creating: "pending",
  pending_upload: "pending",
};

function toImage(i: Image): ProviderImage {
  const createdAt = parseTime(i.created);
  return {
    providerId: i.id,
    name: i.label,
    state: Object.hasOwn(STATE, i.status)
      ? (STATE[i.status] as ImageState)
      : "other",
    carrier: tagCarrier(i.tags),
    ...(i.tags === undefined ? {} : { tags: i.tags }),
    ...(createdAt === undefined ? {} : { createdAt }),
  };
}

const PATH = "/images";

/**
 * Only the account's own images. `is_public` is a documented filterable
 * field; the filter's boolean form is unverified (Task 19), so a public
 * image that comes back anyway is dropped here too.
 */
const PRIVATE = { is_public: false };

export function images(): NonNullable<FleetAdapter["images"]> {
  return {
    async snapshot(ctx, i) {
      const tags = carrierTags(i.fleetId, i.token);
      const disks = await listAll<Disk>(
        ctx,
        `/linode/instances/${numericId(i.serverId, "server")}/disks`,
      );
      // The boot disk: the first that is not swap.
      const disk = disks.find((d) => d.filesystem !== "swap");
      if (disk === undefined) {
        throw new FleetError("VALIDATION", "the server has no disk to capture");
      }
      const image = await call<Image>(ctx, "POST", PATH, {
        body: {
          disk_id: disk.id,
          label: i.name,
          tags,
          // The image keeps taking boot scripts (Metadata user data) on the
          // servers made from it.
          cloud_init: true,
        },
      });
      return toImage(image);
    },

    async get(ctx, id) {
      const i = await getOrNull<Image>(ctx, `${PATH}/${imageSegments(id)}`);
      return i === null ? null : toImage(i);
    },

    async list(ctx, f) {
      const page = await listPage<Image>(ctx, PATH, f.cursor, PRIVATE);
      return {
        ...page,
        items: page.items.filter((i) => i.is_public !== true).map(toImage),
      };
    },

    async findByToken(ctx, token) {
      const all = await listAll<Image>(ctx, PATH, tokenFilter(token), {
        complete: true,
      });
      return (
        all
          .filter((i) => i.is_public !== true)
          .map(toImage)
          .find((i) => i.carrier?.token === token) ?? null
      );
    },

    /** Deletes the image, then its token tag once nothing carries it (never the fleet tag). */
    async delete(ctx, id) {
      const path = `${PATH}/${imageSegments(id)}`;
      const got = await getOrNull<{ tags?: string[] }>(ctx, path);
      await call(ctx, "DELETE", path);
      await dropEmptyTags(ctx, got?.tags ?? []);
    },

    async setCarrier(ctx, id, fleetId, token) {
      withCarrier([], fleetId, token); // validates before any request
      const path = `${PATH}/${imageSegments(id)}`;
      const i = await call<Image>(ctx, "GET", path);
      await call(ctx, "PUT", path, {
        body: { tags: withCarrier(i.tags, fleetId, token) },
      });
    },

    /** A public image (`linode/<ref>`, or the full id), confirmed to exist. */
    async resolveBase(ctx, ref) {
      const id = ref.includes("/") ? ref : `linode/${ref}`;
      const image = await call<Image>(
        ctx,
        "GET",
        `${PATH}/${imageSegments(id)}`,
      );
      return image.id;
    },
  };
}
