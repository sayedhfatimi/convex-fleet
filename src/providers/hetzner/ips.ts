import { carrierFromLabels, nameWithCarrier } from "../../shared/tokens.js";
import type { FleetAdapter, ProviderReservedIp } from "../types.js";
import {
  call,
  carrierLabels,
  getOrNull,
  idOf,
  isObject,
  type Json,
  labelsOf,
  numericId,
  objectIn,
  str,
  timeOf,
} from "./http.js";
import { labelledKind } from "./resource.js";

/** A Primary IP as the adapter returns it. */
export function mapPrimaryIp(raw: Json): ProviderReservedIp {
  const labels = labelsOf(raw.labels);
  const location = isObject(raw.location) ? str(raw.location.name) : undefined;
  const createdAt = timeOf(raw.created);
  const assignee = raw.assignee_id;
  return {
    providerId: idOf(raw.id),
    ip: str(raw.ip) ?? "",
    location: location ?? "",
    ...(typeof assignee === "number" ? { serverId: String(assignee) } : {}),
    carrier: carrierFromLabels(labels),
    labels,
    ...(createdAt === undefined ? {} : { createdAt }),
  };
}

const kind = labelledKind({
  path: "/primary_ips",
  one: "primary_ip",
  many: "primary_ips",
  what: "Primary IP",
  map: mapPrimaryIp,
});

/**
 * Reserved IPs are Primary IPs: IPv4, unassigned, `auto_delete: false` so
 * they outlive their server, bound to a server at its create
 * (`public_net.ipv4`). Names are unique per project, so the name carries
 * the carrier too, and a retried create meeting `409 uniqueness_error` is
 * answered by token.
 */
export const reservedIps: NonNullable<FleetAdapter["reservedIps"]> = {
  async create(ctx, i) {
    const body = {
      name: nameWithCarrier(i.name, i.fleetId, i.token),
      type: "ipv4",
      // The reference: `location` for an unassigned IP, and assignee
      // fields only to assign one. (Plutarc also sends
      // `assignee_type: "server"`; the reference says to omit it.)
      location: i.location,
      auto_delete: false,
      labels: carrierLabels(i.fleetId, i.token),
    };
    return kind.createOnce(ctx, i.fleetId, i.token, async () =>
      mapPrimaryIp(
        objectIn(
          await call(ctx, "POST", "/primary_ips", { body }),
          "primary_ip",
        ),
      ),
    );
  },
  get: kind.get,
  list: kind.list,
  findByToken: kind.findByToken,
  /**
   * Since 2026-05-01 a Primary IP must be unassigned before it is deleted,
   * and unassigning needs its server off. So an IP whose server is gone or
   * off is unassigned first; one on a running server is left as it is, and
   * the provider's refusal (`422 must_be_unassigned`) stands. The unassign
   * is an action: a DELETE that meets it still running is `423 locked`
   * (busy), which the delete retry absorbs.
   */
  async delete(ctx, id) {
    const path = `/primary_ips/${numericId(id, "Primary IP")}`;
    const raw = (await getOrNull(ctx, path))?.primary_ip;
    const assignee = isObject(raw) ? raw.assignee_id : undefined;
    if (typeof assignee === "number") {
      const server = (await getOrNull(ctx, `/servers/${assignee}`))?.server;
      if (!isObject(server) || server.status === "off") {
        await call(ctx, "POST", `${path}/actions/unassign`);
      }
    }
    await call(ctx, "DELETE", path);
  },
  setCarrier: kind.setCarrier,
};
