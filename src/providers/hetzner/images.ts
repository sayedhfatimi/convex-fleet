import { carrierFromLabels, carrierToken } from "../../shared/tokens.js";
import { FleetError } from "../../shared/types.js";
import type { FleetAdapter, ImageState, ProviderImage } from "../types.js";
import {
  call,
  carrierLabels,
  idOf,
  type Json,
  labelsOf,
  listPage,
  numericId,
  objectIn,
  str,
  timeOf,
} from "./http.js";
import { labelledKind } from "./resource.js";

function stateOf(status: unknown): ImageState {
  if (status === "creating") return "pending";
  if (status === "available") return "available";
  return "other";
}

/**
 * An image as the adapter returns it. A snapshot has no name (`null`), only
 * a description, which is where the adapter puts the app's name.
 */
export function mapImage(raw: Json): ProviderImage {
  const labels = labelsOf(raw.labels);
  const createdAt = timeOf(raw.created);
  return {
    providerId: idOf(raw.id),
    name: str(raw.description) ?? str(raw.name) ?? "",
    state: stateOf(raw.status),
    carrier: carrierFromLabels(labels),
    labels,
    ...(createdAt === undefined ? {} : { createdAt }),
  };
}

const kind = labelledKind({
  path: "/images",
  one: "image",
  many: "images",
  what: "image",
  map: mapImage,
  listQuery: { type: "snapshot" },
});

/** Snapshots: global (any location), never copied, with labels. */
export const images: NonNullable<FleetAdapter["images"]> = {
  async snapshot(ctx, i) {
    carrierToken(i.fleetId, i.token); // validates both before any request
    const path = `/servers/${numericId(i.serverId, "server")}/actions/create_image`;
    const body = {
      type: "snapshot",
      description: i.name,
      labels: carrierLabels(i.fleetId, i.token),
    };
    return mapImage(objectIn(await call(ctx, "POST", path, { body }), "image"));
  },
  get: kind.get,
  list: kind.list,
  findByToken: kind.findByToken,
  delete: kind.delete,
  setCarrier: kind.setCarrier,
  /**
   * A public system image by name (`ubuntu-24.04`), which POST /servers
   * takes as it is: Hetzner picks the x86 or Arm build from the server type.
   * Images are not regional, so `location` does not narrow it.
   */
  async resolveBase(ctx, ref) {
    const page = await listPage(ctx, "/images", "images", undefined, {
      type: "system",
      name: ref,
    });
    const found = page.items.find((raw) => raw.name === ref);
    if (found === undefined) {
      throw new FleetError("NOT_FOUND", `no system image named ${ref}`);
    }
    return ref;
  },
};
