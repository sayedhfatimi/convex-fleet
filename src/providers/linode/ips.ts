import { tokenTag } from "../../shared/tokens.js";
import type { FleetAdapter, ProviderReservedIp } from "../types.js";
import {
  call,
  carrierTags,
  getOrNull,
  listAll,
  listPage,
  segment,
  tokenFilter,
} from "./http.js";
import { dropEmptyTags } from "./tags.js";

/**
 * Reserved IPv4 addresses (`/networking/reserved/ips`). The id is the
 * address. An address stays reserved, and billed, after its Linode is
 * deleted. It binds at create (`ipv4: [address]` on the instance), so there
 * is no attach or detach here.
 *
 * Carrier: the API takes `tags` at create and filters on them (GA
 * 2026-07-01), and the create sends the carrier tags. But the carrier is
 * declared `none` until Task 19 proves live that the tags are kept and
 * filterable: until then `carrier` is always `null` (a delete is guarded by
 * the row's fleet id, and the sweep never deletes one) and there is no
 * `setCarrier`. `findByToken` already lists by the token tag, so it can
 * reconcile an ambiguous create if the tags hold; it finds nothing if not.
 */
type ReservedIp = {
  address: string;
  region: string;
  linode_id?: number | null;
  tags?: string[];
};

function toIp(r: ReservedIp): ProviderReservedIp {
  return {
    providerId: r.address,
    ip: r.address,
    location: r.region,
    ...(typeof r.linode_id === "number"
      ? { serverId: String(r.linode_id) }
      : {}),
    carrier: null,
    ...(r.tags === undefined ? {} : { tags: r.tags }),
  };
}

const PATH = "/networking/reserved/ips";

export function reservedIps(): NonNullable<FleetAdapter["reservedIps"]> {
  return {
    async create(ctx, i) {
      const tags = carrierTags(i.fleetId, i.token);
      // Linode reserved IPs have no name or label: `i.name` is the row's only.
      const r = await call<ReservedIp>(ctx, "POST", PATH, {
        body: { region: i.location, tags },
      });
      return toIp(r);
    },

    async get(ctx, id, location) {
      const r = await getOrNull<ReservedIp>(ctx, `${PATH}/${segment(id)}`);
      if (r === null) return null;
      return location === undefined || r.region === location ? toIp(r) : null;
    },

    async list(ctx, f) {
      const page = await listPage<ReservedIp>(
        ctx,
        PATH,
        f.cursor,
        f.location === undefined ? undefined : { region: f.location },
      );
      return { ...page, items: page.items.map(toIp) };
    },

    async findByToken(ctx, token, location) {
      const tag = tokenTag(token);
      const all = await listAll<ReservedIp>(ctx, PATH, tokenFilter(token), {
        complete: true,
      });
      const hit = all.find(
        (r) =>
          (r.tags ?? []).includes(tag) &&
          (location === undefined || r.region === location),
      );
      return hit === undefined ? null : toIp(hit);
    },

    /** Deletes the address, then its token tag once nothing carries it (never the fleet tag). */
    async delete(ctx, id) {
      const path = `${PATH}/${segment(id)}`;
      const got = await getOrNull<{ tags?: string[] }>(ctx, path);
      await call(ctx, "DELETE", path);
      await dropEmptyTags(ctx, got?.tags ?? []);
    },
  };
}
