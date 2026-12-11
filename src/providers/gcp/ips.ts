import { nameWithCarrier, parseCarrier } from "../../shared/tokens.js";
import type {
  AdapterContext,
  CreateReservedIpInput,
  FleetAdapter,
  ListFilter,
  Page,
  ProviderReservedIp,
} from "../types.js";
import {
  aggregatedPage,
  allPages,
  compute,
  gcpName,
  lastSegment,
  listPage,
  orNull,
  regionOf,
  regionOfLocation,
  timeOf,
  zoneOf,
} from "./http.js";
import { addressId, parseAddressId, serverId } from "./ids.js";
import { type Operation, settle } from "./operations.js";

/** Pages `findByToken` reads: a project holds few addresses. */
const FIND_CAP = 5;

export type RawAddress = {
  name: string;
  address?: string;
  region?: string;
  status?: string;
  users?: string[] | null;
  creationTimestamp?: string;
};

/** The instance a `users[]` link names, as a server id (`<zone>/<name>`). */
function serverOf(users: string[] | null | undefined): string | undefined {
  for (const link of users ?? []) {
    const m = /\/zones\/([^/]+)\/instances\/([^/]+)$/.exec(link);
    if (m) return serverId(m[1] as string, m[2] as string);
  }
  return undefined;
}

/**
 * An address as the provider lists it: its region is its location (an
 * adopted address's row keeps that region; a made one's the zone it was
 * asked for).
 */
export function toIp(r: RawAddress): ProviderReservedIp {
  const region = lastSegment(r.region) ?? "";
  const ip: ProviderReservedIp = {
    providerId: addressId(region, r.name),
    ip: r.address ?? "",
    location: region,
    carrier: parseCarrier(r.name),
  };
  const server = serverOf(r.users);
  if (server !== undefined) ip.serverId = server;
  const createdAt = timeOf(r.creationTimestamp);
  if (createdAt !== undefined) ip.createdAt = createdAt;
  return ip;
}

function addressPath(id: string): string {
  const { region, name } = parseAddressId(id);
  return `regions/${region}/addresses/${name}`;
}

export const reservedIps: NonNullable<FleetAdapter["reservedIps"]> = {
  /**
   * `addresses.insert` in the zone's region: an external address whose
   * name ends in the carrier (labels are set only by `setLabels`, after
   * the insert). Waited on, then read. It is bound in the server's insert
   * (`attach: "atCreate"`).
   */
  async create(ctx: AdapterContext, i: CreateReservedIpInput) {
    const zone = zoneOf(i.location);
    const region = regionOf(zone);
    const name = gcpName(nameWithCarrier(i.name, i.fleetId, i.token));
    const op = await compute<Operation>(
      ctx,
      "POST",
      `regions/${region}/addresses`,
      { body: { name, addressType: "EXTERNAL" } },
    );
    await settle(ctx, op);
    const raw = await compute<RawAddress>(
      ctx,
      "GET",
      addressPath(addressId(region, name)),
    );
    return { ...toIp(raw), location: zone };
  },

  /** By `<region>/<name>`; the location (a zone or a region) is not needed. */
  async get(ctx: AdapterContext, id: string) {
    const raw = await orNull(compute<RawAddress>(ctx, "GET", addressPath(id)));
    return raw === null ? null : toIp(raw);
  },

  /** Regional with a location (a zone or a region); else aggregated. */
  async list(
    ctx: AdapterContext,
    f: ListFilter,
  ): Promise<Page<ProviderReservedIp>> {
    const page =
      f.location === undefined
        ? await aggregatedPage<RawAddress>(
            ctx,
            "aggregated/addresses",
            "addresses",
            f.cursor,
          )
        : await listPage<RawAddress>(
            ctx,
            `regions/${regionOfLocation(f.location)}/addresses`,
            f.cursor,
          );
    return { ...page, items: page.items.map(toIp) };
  },

  /** The aggregated list, matched on the name's carrier exactly. */
  async findByToken(ctx: AdapterContext, token: string, location?: string) {
    const region =
      location === undefined ? undefined : regionOfLocation(location);
    const all = await allPages(
      ctx,
      FIND_CAP,
      (cursor) =>
        aggregatedPage<RawAddress>(
          ctx,
          "aggregated/addresses",
          "addresses",
          cursor,
          { whole: true },
        ),
      { complete: "GET aggregated/addresses by token" },
    );
    const hit = all
      .map(toIp)
      .find(
        (ip) =>
          ip.carrier?.token === token &&
          (region === undefined || ip.location === region),
      );
    return hit ?? null;
  },

  /** Returns once accepted; while a server still uses it, `resourceInUseByAnotherResource` (busy). */
  async delete(ctx: AdapterContext, id: string) {
    await compute(ctx, "DELETE", addressPath(id));
  },
};
