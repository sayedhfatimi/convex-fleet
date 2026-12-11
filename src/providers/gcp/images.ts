import { isProviderCallError } from "../../shared/classify.js";
import { malformedReply } from "../../shared/paging.js";
import {
  carrierFromLabels,
  carrierToken,
  GCP_LABEL_FLEET,
  GCP_LABEL_KEYS,
  GCP_LABEL_TOKEN,
  nameWithCarrier,
  parseCarrier,
} from "../../shared/tokens.js";
import { FleetError } from "../../shared/types.js";
import type {
  AdapterContext,
  FleetAdapter,
  ImageState,
  ListFilter,
  Page,
  ProviderImage,
  SnapshotInput,
} from "../types.js";
import { classify } from "./errors.js";
import {
  allPages,
  compute,
  gcpName,
  lastSegment,
  listPage,
  orNull,
  seg,
  timeOf,
  zoneOf,
} from "./http.js";
import { nameOf, parseServerId } from "./ids.js";
import {
  beforeInsert,
  OPERATION_PENDING,
  OPERATION_WAIT_FAILED,
  type Operation,
  settle,
} from "./operations.js";
import { type RawInstance, tokenFilter } from "./servers.js";

/** Pages `findByToken` reads with the label filter, and without it. */
const FIND_CAP = 3;
const SCAN_CAP = 10;

type RawImage = {
  name: string;
  status?: string;
  labels?: Record<string, string> | null;
  labelFingerprint?: string;
  creationTimestamp?: string;
};

/** The Image resource's `status` enum. */
const STATE: Record<string, ImageState> = {
  PENDING: "pending",
  READY: "available",
};

export function toImage(r: RawImage): ProviderImage {
  const labels = { ...(r.labels ?? {}) };
  // Labels at insert are UNVERIFIED (plan Contract 9): the name's carrier
  // stands in where they are missing.
  const image: ProviderImage = {
    providerId: r.name,
    name: r.name,
    state:
      r.status !== undefined && Object.hasOwn(STATE, r.status)
        ? (STATE[r.status] as ImageState)
        : "other",
    carrier:
      carrierFromLabels(labels, GCP_LABEL_KEYS) ??
      (labels[GCP_LABEL_FLEET] === undefined ? parseCarrier(r.name) : null),
    labels,
  };
  const createdAt = timeOf(r.creationTimestamp);
  if (createdAt !== undefined) image.createdAt = createdAt;
  return image;
}

const imagePath = (id: string) => `global/images/${nameOf(id)}`;

/** The boot disk of a server, as `zones/<zone>/disks/<name>`, or `VALIDATION`. */
function bootDiskOf(raw: RawInstance): string {
  const source = raw.disks?.find((d) => d.boot === true)?.source;
  const m =
    typeof source === "string"
      ? /\/zones\/([^/]+)\/disks\/([^/]+)$/.exec(source)
      : null;
  if (!m) {
    throw new FleetError("VALIDATION", "the server has no boot disk to image");
  }
  return `zones/${zoneOf(m[1] as string)}/disks/${nameOf(m[2] as string)}`;
}

/** A pending operation's outcome: the image exists, or will; it is read again until available. */
function stillRunning(e: unknown): boolean {
  return (
    isProviderCallError(e) &&
    (e.code === OPERATION_PENDING || e.code === OPERATION_WAIT_FAILED)
  );
}

export const images: NonNullable<FleetAdapter["images"]> = {
  /**
   * `images.insert` from the server's boot disk with `forceCreate`, so a
   * running server is imaged without a reboot (crash-consistent), the
   * carrier as labels and at the end of the name. Waited on; an image still
   * being made when the wait runs out is returned `pending`, and the
   * component reads it again until it is available.
   */
  async snapshot(ctx: AdapterContext, i: SnapshotInput) {
    const name = gcpName(nameWithCarrier(i.name, i.fleetId, i.token));
    const { zone, name: server } = parseServerId(i.serverId);
    let raw: RawInstance;
    try {
      raw = await compute<RawInstance>(
        ctx,
        "GET",
        `zones/${zone}/instances/${server}`,
      );
    } catch (e) {
      throw beforeInsert(e, classify);
    }
    const labels = { [GCP_LABEL_FLEET]: i.fleetId, [GCP_LABEL_TOKEN]: i.token };
    const op = await compute<Operation>(ctx, "POST", "global/images", {
      query: { forceCreate: "true" },
      body: { name, sourceDisk: bootDiskOf(raw), labels },
    });
    try {
      await settle(ctx, op);
    } catch (e) {
      if (!stillRunning(e)) throw e;
      return {
        providerId: name,
        name,
        state: "pending",
        carrier: { fleetId: i.fleetId, token: i.token },
        labels,
      };
    }
    const made: ProviderImage = {
      providerId: name,
      name,
      state: "pending",
      carrier: { fleetId: i.fleetId, token: i.token },
      labels,
    };
    // The image is made: a read that fails now leaves it pending, read
    // again later, never a failed create.
    try {
      return toImage(await compute<RawImage>(ctx, "GET", imagePath(name)));
    } catch (e) {
      if (isProviderCallError(e)) return made;
      throw e;
    }
  },

  async get(ctx: AdapterContext, id: string) {
    const raw = await orNull(compute<RawImage>(ctx, "GET", imagePath(id)));
    return raw === null ? null : toImage(raw);
  },

  /** The project's own images (global: `location` is ignored). */
  async list(ctx: AdapterContext, f: ListFilter): Promise<Page<ProviderImage>> {
    const page = await listPage<RawImage>(ctx, "global/images", f.cursor);
    return { ...page, items: page.items.map(toImage) };
  },

  /** Listed by the token label (unfiltered if Google refuses the filter), matched exactly. */
  async findByToken(ctx: AdapterContext, token: string) {
    carrierToken("a", token);
    const read = (cap: number, query: Record<string, string>) =>
      allPages(
        ctx,
        cap,
        (cursor) => listPage<RawImage>(ctx, "global/images", cursor, query),
        { complete: "GET global/images by token" },
      );
    // Unfiltered too when the filter finds nothing: an image whose labels
    // didn't take at insert carries the carrier in its name only.
    let all: RawImage[] = [];
    try {
      all = await read(FIND_CAP, { filter: tokenFilter(token) });
    } catch (e) {
      if (!isProviderCallError(e) || e.status !== 400) throw e;
    }
    if (!all.map(toImage).some((i) => i.carrier?.token === token)) {
      all = await read(SCAN_CAP, {});
    }
    return all.map(toImage).find((i) => i.carrier?.token === token) ?? null;
  },

  async delete(ctx: AdapterContext, id: string) {
    await compute(ctx, "DELETE", imagePath(id));
  },

  /** The two carrier labels, with the label fingerprint, keeping the others. */
  async setCarrier(
    ctx: AdapterContext,
    id: string,
    fleetId: string,
    token: string,
  ) {
    carrierToken(fleetId, token);
    const raw = await compute<RawImage>(ctx, "GET", imagePath(id));
    await compute(ctx, "POST", `${imagePath(id)}/setLabels`, {
      body: {
        labels: {
          ...(raw.labels ?? {}),
          [GCP_LABEL_FLEET]: fleetId,
          [GCP_LABEL_TOKEN]: token,
        },
        labelFingerprint: raw.labelFingerprint,
      },
    });
  },

  /**
   * A base image reference `<project>/<family>` (`debian-cloud/debian-12`)
   * as the family's current image's path, `projects/<p>/global/images/<n>`.
   * Families are global: `location` is not used.
   */
  async resolveBase(ctx: AdapterContext, ref: string) {
    const parts = ref.split("/");
    if (parts.length !== 2) {
      throw new FleetError(
        "VALIDATION",
        "a GCP base image is <project>/<family> (debian-cloud/debian-12)",
      );
    }
    const project = seg(parts[0] as string, "GCP project id");
    const family = gcpName(seg(parts[1] as string, "image family"));
    const raw = await compute<RawImage & { selfLink?: string }>(
      ctx,
      "GET",
      `global/images/family/${family}`,
      { project },
    );
    const found =
      lastSegment(raw?.selfLink) ??
      (typeof raw?.name === "string" ? raw.name : undefined);
    if (found === undefined) {
      throw malformedReply(`GET ${project}/global/images/family: no image`);
    }
    return `projects/${project}/global/images/${gcpName(found)}`;
  },
};
