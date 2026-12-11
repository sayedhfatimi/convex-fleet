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
import { afterAccepted, type Operation, settle } from "./operations.js";

/** Pages `findByToken` reads: a project holds few addresses. */
const FIND_CAP = 5;

export type RawAddress = {
  name: string;
  address?: string;
  region?: string;
  addressType?: string;
  status?: string;
  users?: string[] | null;
  labels?: Record<string, string> | null;
  creationTimestamp?: string;
};

/**
 * Whether an address can be a server's reserved IP: a regional external
 * one. Internal addresses (subnet, load-balancer and peering
 * reservations) and global ones are never listed as reserved IPs.
 * (`addressType` absent means `EXTERNAL`.)
 */
function isReservedIp(r: RawAddress): boolean {
  return (
    (r.addressType === undefined || r.addressType === "EXTERNAL") &&
    lastSegment(r.region) !== undefined
  );
}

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
 * asked for). Its `status` (`RESERVING`, `RESERVED`, `IN_USE`) is not
 * read: `serverId` says whether an instance holds it, and an address in
 * use by something else (a forwarding rule) reads as unattached.
 */
export function toIp(r: RawAddress): ProviderReservedIp {
  const region = lastSegment(r.region) ?? "";
  const ip: ProviderReservedIp = {
    providerId: addressId(region, r.name),
    ip: r.address ?? "",
    location: region,
    carrier: parseCarrier(r.name),
    labels: { ...(r.labels ?? {}) },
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
    try {
      const raw = await compute<RawAddress>(
        ctx,
        "GET",
        addressPath(addressId(region, name)),
      );
      return { ...toIp(raw), location: zone };
    } catch (e) {
      throw afterAccepted(e, `the address ${name}`);
    }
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
    return { ...page, items: page.items.filter(isReservedIp).map(toIp) };
  },

  /**
   * The region's list where a location (a zone or a region) is given, else
   * the aggregated one, matched on the name's carrier exactly.
   */
  async findByToken(ctx: AdapterContext, token: string, location?: string) {
    const region =
      location === undefined ? undefined : regionOfLocation(location);
    const all = await allPages(
      ctx,
      FIND_CAP,
      (cursor) =>
        region === undefined
          ? aggregatedPage<RawAddress>(
              ctx,
              "aggregated/addresses",
              "addresses",
              cursor,
            )
          : listPage<RawAddress>(ctx, `regions/${region}/addresses`, cursor),
      { complete: "GET addresses by token" },
    );
    const hit = all
      .filter(isReservedIp)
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

  /**
   * A static external address binds in any zone of its region, so a zone
   * or a region is its region (a made address's row holds the zone it was
   * asked for, an adopted one's the region it is listed in); `null` for
   * anything that is neither.
   */
  regionOf(location: string) {
    try {
      return regionOfLocation(location);
    } catch {
      return null;
    }
  },
};
