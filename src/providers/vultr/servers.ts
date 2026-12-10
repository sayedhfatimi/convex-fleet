import { encodeBootScript } from "../../shared/bootScript.js";
import { pathSegment } from "../../shared/http.js";
import {
  carrierFromTags,
  carrierToken,
  fleetTag,
  TAG_FLEET_PREFIX,
  TAG_TOKEN_PREFIX,
  tokenTag,
} from "../../shared/tokens.js";
import { type Capabilities, FleetError } from "../../shared/types.js";
import type { FleetAdapter, ProviderServer, ServerState } from "../types.js";
import { call, getOrNull, listAll, page } from "./http.js";
import { inLocation, timeOf } from "./util.js";

/** The fields of a Vultr instance this adapter reads (create-, get-, list-instances). */
export type VultrInstance = {
  id: string;
  label: string;
  region: string;
  plan: string;
  /** active, pending, suspended, resizing */
  status: string;
  /** running, stopped */
  power_status: string;
  main_ip: string;
  v6_main_ip?: string;
  date_created?: string;
  firewall_group_id?: string;
  tags?: string[];
};

function stateOf(i: VultrInstance): ServerState {
  if (i.status === "pending") return "pending";
  if (i.status === "active") {
    if (i.power_status === "running") return "running";
    if (i.power_status === "stopped") return "off";
  }
  return "other";
}

/** The instance as the contract's server; `0.0.0.0` (not yet assigned) and `""` are no address. */
export function toServer(i: VultrInstance): ProviderServer {
  const tags = i.tags ?? [];
  const out: ProviderServer = {
    providerId: i.id,
    name: i.label,
    location: i.region,
    serverType: i.plan,
    state: stateOf(i),
    carrier: carrierFromTags(tags),
    tags,
  };
  if (i.main_ip && i.main_ip !== "0.0.0.0") out.ipv4 = i.main_ip;
  if (i.v6_main_ip) out.ipv6 = i.v6_main_ip;
  const createdAt = timeOf(i.date_created);
  if (createdAt !== undefined) out.createdAt = createdAt;
  return out;
}

function capability(name: string): FleetError {
  return new FleetError(
    "CAPABILITY",
    `this adapter does not declare ${name}`,
    name,
  );
}

/** The tags with this fleet's carrier in place of any carrier tags. */
export function tagsWithCarrier(
  tags: readonly string[],
  fleetId: string,
  token: string,
): string[] {
  return [
    ...tags.filter(
      (t) => !t.startsWith(TAG_FLEET_PREFIX) && !t.startsWith(TAG_TOKEN_PREFIX),
    ),
    fleetTag(fleetId),
    tokenTag(token),
  ];
}

const OS_ID = /^\d+$/;

export function servers(caps: Capabilities): FleetAdapter["servers"] {
  return {
    async create(ctx, i) {
      // Everything refusable is refused here, before any request.
      const userData =
        i.bootScript === undefined
          ? undefined
          : encodeBootScript(i.bootScript, caps.bootScript);
      carrierToken(i.fleetId, i.token);
      if (
        i.reservedIp !== undefined &&
        !(caps.reservedIps && caps.reservedIps.attach === "atCreate")
      ) {
        throw capability("reservedIps.attach atCreate");
      }
      if (i.firewallIds.length > 1) {
        throw new FleetError(
          "VALIDATION",
          "this provider attaches at most one firewall group to a server",
        );
      }
      if (i.sshKeys.inline.length > 0) throw capability("sshKeys inline");

      const body: Record<string, unknown> = {
        region: i.location,
        plan: i.serverType,
        label: i.name,
        // A base image resolves to a numeric os_id; anything else is a snapshot id.
        ...(OS_ID.test(i.image)
          ? { os_id: Number(i.image) }
          : { snapshot_id: i.image }),
        tags: [fleetTag(i.fleetId), tokenTag(i.token)],
      };
      if (i.sshKeys.providerIds.length > 0) {
        body.sshkey_id = [...i.sshKeys.providerIds];
      }
      const [firewall] = i.firewallIds;
      if (firewall !== undefined) body.firewall_group_id = firewall;
      if (userData !== undefined) body.user_data = userData;
      // Only where `attach` is declared `atCreate` (Task 19 proves it first).
      if (i.reservedIp !== undefined) {
        body.reserved_ipv4 = i.reservedIp.providerId;
      }
      const reply = await call<{ instance: VultrInstance }>(
        ctx,
        "POST",
        "/instances",
        {
          body,
          secrets:
            i.bootScript === undefined || userData === undefined
              ? []
              : [i.bootScript, userData],
        },
      );
      return toServer(reply.instance);
    },

    async get(ctx, id, location) {
      const reply = await getOrNull<{ instance: VultrInstance }>(
        ctx,
        `/instances/${pathSegment(id)}`,
      );
      if (reply === null || !inLocation(reply.instance.region, location)) {
        return null;
      }
      return toServer(reply.instance);
    },

    async list(ctx, f) {
      const p = await page<VultrInstance>(
        ctx,
        "/instances",
        "instances",
        f.cursor,
        {
          region: f.location,
        },
      );
      return { ...p, items: p.items.map(toServer) };
    },

    async findByToken(ctx, token, location) {
      // The documented `tag` filter narrows the listing; the carrier is still
      // parsed and checked, so a loose filter cannot return the wrong one.
      const found = await listAll<VultrInstance>(
        ctx,
        "/instances",
        "instances",
        {
          tag: tokenTag(token),
          region: location,
        },
        { complete: true },
      );
      for (const i of found) {
        const s = toServer(i);
        if (s.carrier?.token === token && inLocation(s.location, location)) {
          return s;
        }
      }
      return null;
    },

    async delete(ctx, id) {
      await call(ctx, "DELETE", `/instances/${pathSegment(id)}`);
    },

    async power(ctx, id, action) {
      const verb = { on: "start", off: "halt", reboot: "reboot" }[action];
      await call(ctx, "POST", `/instances/${pathSegment(id)}/${verb}`);
    },

    async setCarrier(ctx, id, fleetId, token) {
      carrierToken(fleetId, token);
      const path = `/instances/${pathSegment(id)}`;
      const { instance } = await call<{ instance: VultrInstance }>(
        ctx,
        "GET",
        path,
      );
      await call(ctx, "PATCH", path, {
        body: { tags: tagsWithCarrier(instance.tags ?? [], fleetId, token) },
      });
    },
  };
}
