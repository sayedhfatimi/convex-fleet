import { ProviderCallError } from "../../shared/classify.js";
import { pathSegment } from "../../shared/http.js";
import {
  carrierToken,
  nameWithCarrier,
  parseCarrier,
} from "../../shared/tokens.js";
import type { FleetAdapter, ProviderReservedIp } from "../types.js";
import { call, getOrNull, listAll, page } from "./http.js";
import type { VultrInstance } from "./servers.js";
import { inLocation, textWithCarrier } from "./util.js";

/** A Vultr reserved IP (create-, get-, list-reserved-ips). No creation time is documented. */
type VultrReservedIp = {
  id: string;
  region: string;
  ip_type: string;
  subnet: string;
  subnet_size: number;
  label: string;
  /** `""` when unattached (field evidence, Plutarc). */
  instance_id: string;
};

/** The carrier is the label's end: Vultr gives a reserved IP no tags and no filter. */
function toReservedIp(r: VultrReservedIp): ProviderReservedIp {
  const out: ProviderReservedIp = {
    providerId: r.id,
    ip: r.subnet,
    location: r.region,
    carrier: parseCarrier(r.label ?? ""),
  };
  if (r.instance_id) out.serverId = r.instance_id;
  return out;
}

export type PollOptions = {
  /** Between instance reads while waiting for `active`. */
  intervalMs: number;
  /** Instance reads before giving up. */
  attempts: number;
};

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export function reservedIps(
  poll: PollOptions,
): NonNullable<FleetAdapter["reservedIps"]> {
  const path = (id: string) => `/reserved-ips/${pathSegment(id)}`;
  return {
    async create(ctx, i) {
      const label = nameWithCarrier(i.name, i.fleetId, i.token);
      const reply = await call<{ reserved_ip: VultrReservedIp }>(
        ctx,
        "POST",
        "/reserved-ips",
        { body: { region: i.location, ip_type: "v4", label } },
      );
      return toReservedIp(reply.reserved_ip);
    },

    async get(ctx, id, location) {
      const reply = await getOrNull<{ reserved_ip: VultrReservedIp }>(
        ctx,
        path(id),
      );
      if (reply === null || !inLocation(reply.reserved_ip.region, location)) {
        return null;
      }
      return toReservedIp(reply.reserved_ip);
    },

    async list(ctx, f) {
      // No region filter is documented: one page, narrowed here.
      const p = await page<VultrReservedIp>(
        ctx,
        "/reserved-ips",
        "reserved_ips",
        f.cursor,
      );
      return {
        ...p,
        items: p.items
          .filter((r) => inLocation(r.region, f.location))
          .map(toReservedIp),
      };
    },

    async findByToken(ctx, token, location) {
      const all = await listAll<VultrReservedIp>(
        ctx,
        "/reserved-ips",
        "reserved_ips",
        {},
        { complete: true },
      );
      for (const r of all) {
        const ip = toReservedIp(r);
        if (ip.carrier?.token === token && inLocation(ip.location, location)) {
          return ip;
        }
      }
      return null;
    },

    async delete(ctx, id) {
      await call(ctx, "DELETE", path(id));
    },

    /**
     * Vultr refuses the attach until the instance is `active` (Plutarc's
     * `attachReservedIp`), so this reads the instance until it is, then
     * attaches.
     */
    async attach(ctx, id, serverId) {
      // Both paths are built (and checked) before the first read.
      const attachPath = `${path(id)}/attach`;
      const instancePath = `/instances/${pathSegment(serverId)}`;
      for (let n = 1; ; n++) {
        const { instance } = await call<{ instance: VultrInstance }>(
          ctx,
          "GET",
          instancePath,
        );
        if (instance.status === "active") break;
        if (n >= poll.attempts) {
          // Busy (409), as the AWS attach's timeout: the attach step is
          // retried, where a FleetError would end it for good.
          throw new ProviderCallError({
            status: 409,
            code: "instance_not_active",
            message: `the server was not active after ${poll.attempts} checks; the reserved IP is not attached yet`,
          });
        }
        await sleep(poll.intervalMs);
      }
      await call(ctx, "POST", attachPath, {
        body: { instance_id: serverId },
      });
    },

    async detach(ctx, id) {
      await call(ctx, "POST", `${path(id)}/detach`);
    },

    async setCarrier(ctx, id, fleetId, token) {
      carrierToken(fleetId, token);
      const { reserved_ip } = await call<{ reserved_ip: VultrReservedIp }>(
        ctx,
        "GET",
        path(id),
      );
      await call(ctx, "PATCH", path(id), {
        body: {
          label: textWithCarrier(reserved_ip.label ?? "", fleetId, token),
        },
      });
    },
  };
}
