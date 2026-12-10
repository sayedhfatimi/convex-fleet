import { pathSegment } from "../../shared/http.js";
import {
  carrierToken,
  nameWithCarrier,
  parseCarrier,
  stripCarrier,
} from "../../shared/tokens.js";
import { FleetError } from "../../shared/types.js";
import type { FleetAdapter, ImageState, ProviderImage } from "../types.js";
import { call, getOrNull, listAll, page } from "./http.js";
import { textWithCarrier, timeOf } from "./util.js";

/**
 * A Vultr snapshot (create-, get-, list-snapshots). Snapshots are
 * account-wide: a create in any region may use one.
 */
type VultrSnapshot = {
  id: string;
  description: string;
  /** pending, complete (the documented examples' values) */
  status: string;
  date_created?: string;
};

/** A Vultr operating system (list-os). */
type VultrOs = { id: number; name: string };

function stateOf(status: string): ImageState {
  if (status === "complete") return "available";
  if (status === "pending") return "pending";
  return "other";
}

/** The carrier is the description's end; the name is the description without it. */
function toImage(s: VultrSnapshot): ProviderImage {
  const description = s.description ?? "";
  const out: ProviderImage = {
    providerId: s.id,
    name: stripCarrier(description),
    state: stateOf(s.status),
    carrier: parseCarrier(description),
  };
  const createdAt = timeOf(s.date_created);
  if (createdAt !== undefined) out.createdAt = createdAt;
  return out;
}

export function images(): NonNullable<FleetAdapter["images"]> {
  const path = (id: string) => `/snapshots/${pathSegment(id)}`;
  return {
    /** Vultr has no no-reboot option; `snapshotReboots` is declared false (unverified, Task 19). */
    async snapshot(ctx, i) {
      const description = nameWithCarrier(i.name, i.fleetId, i.token);
      const reply = await call<{ snapshot: VultrSnapshot }>(
        ctx,
        "POST",
        "/snapshots",
        { body: { instance_id: i.serverId, description } },
      );
      return toImage(reply.snapshot);
    },

    async get(ctx, id) {
      const reply = await getOrNull<{ snapshot: VultrSnapshot }>(ctx, path(id));
      return reply === null ? null : toImage(reply.snapshot);
    },

    async list(ctx, f) {
      const p = await page<VultrSnapshot>(
        ctx,
        "/snapshots",
        "snapshots",
        f.cursor,
      );
      return { ...p, items: p.items.map(toImage) };
    },

    /**
     * Lists and parses: the documented `description` filter needs the whole
     * description, and a token alone does not give it.
     */
    async findByToken(ctx, token) {
      const all = await listAll<VultrSnapshot>(
        ctx,
        "/snapshots",
        "snapshots",
        {},
        { complete: true },
      );
      for (const s of all) {
        const image = toImage(s);
        if (image.carrier?.token === token) return image;
      }
      return null;
    },

    async delete(ctx, id) {
      await call(ctx, "DELETE", path(id));
    },

    async setCarrier(ctx, id, fleetId, token) {
      carrierToken(fleetId, token);
      const { snapshot } = await call<{ snapshot: VultrSnapshot }>(
        ctx,
        "GET",
        path(id),
      );
      await call(ctx, "PUT", path(id), {
        body: {
          description: textWithCarrier(
            snapshot.description ?? "",
            fleetId,
            token,
          ),
        },
      });
    },

    /**
     * A base image reference (an OS name such as `Ubuntu 24.04 LTS x64`, or
     * its numeric id) as its `os_id`, read from `/os` on every call. Operating
     * systems are not regional, so `location` does not narrow it.
     */
    async resolveBase(ctx, ref) {
      const all = await listAll<VultrOs>(ctx, "/os", "os");
      const wanted = ref.trim().toLowerCase();
      const found = all.find(
        (os) => String(os.id) === wanted || os.name.toLowerCase() === wanted,
      );
      if (found === undefined) {
        throw new FleetError(
          "NOT_FOUND",
          `no operating system matches the base image ${ref}`,
        );
      }
      return String(found.id);
    },
  };
}
