import { encodeBootScript } from "../../shared/bootScript.js";
import { carrierFromLabels, nameWithCarrier } from "../../shared/tokens.js";
import { FleetError } from "../../shared/types.js";
import type {
  AdapterContext,
  CreateServerInput,
  FleetAdapter,
  ProviderServer,
  ServerState,
} from "../types.js";
import { HETZNER_CAPABILITIES } from "./capabilities.js";
import {
  call,
  carrierLabels,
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

const STATES: Readonly<Record<string, ServerState>> = {
  initializing: "pending",
  starting: "pending",
  running: "running",
  off: "off",
  deleting: "deleting",
};

function stateOf(status: unknown): ServerState {
  return typeof status === "string" && Object.hasOwn(STATES, status)
    ? (STATES[status] as ServerState)
    : "other";
}

/** A Hetzner server object as the adapter returns it. */
export function mapServer(raw: Json): ProviderServer {
  const labels = labelsOf(raw.labels);
  const location = isObject(raw.location) ? str(raw.location.name) : undefined;
  const serverType = isObject(raw.server_type)
    ? str(raw.server_type.name)
    : undefined;
  const net = isObject(raw.public_net) ? raw.public_net : {};
  const ipv4 = isObject(net.ipv4) ? str(net.ipv4.ip) : undefined;
  // The server's IPv6 network as Hetzner gives it (`2001:db8::/64`).
  const ipv6 = isObject(net.ipv6) ? str(net.ipv6.ip) : undefined;
  const createdAt = timeOf(raw.created);
  return {
    providerId: idOf(raw.id),
    name: str(raw.name) ?? "",
    location: location ?? "",
    serverType: serverType ?? "",
    state: stateOf(raw.status),
    ...(ipv4 === undefined ? {} : { ipv4 }),
    ...(ipv6 === undefined ? {} : { ipv6 }),
    carrier: carrierFromLabels(labels),
    labels,
    ...(createdAt === undefined ? {} : { createdAt }),
  };
}

const kind = labelledKind({
  path: "/servers",
  one: "server",
  many: "servers",
  what: "server",
  map: mapServer,
});

const POWER = { on: "poweron", off: "shutdown", reboot: "reboot" } as const;

/**
 * Creates a server carrying the carrier in its labels and its name (names
 * are unique per project, so a create retried after a lost reply meets
 * `409 uniqueness_error` and is answered by token). Everything is checked
 * before the request: the name, the boot script's size, the ids.
 */
async function create(
  ctx: AdapterContext,
  i: CreateServerInput,
): Promise<ProviderServer> {
  if (i.sshKeys.inline.length > 0) {
    throw new FleetError(
      "CAPABILITY",
      "Hetzner takes SSH keys as objects, not inline",
      "sshKeys",
    );
  }
  const name = nameWithCarrier(i.name, i.fleetId, i.token);
  const userData =
    i.bootScript === undefined
      ? undefined
      : encodeBootScript(i.bootScript, HETZNER_CAPABILITIES.bootScript);
  const body: Json = {
    name,
    location: i.location,
    server_type: i.serverType,
    image: i.image,
    start_after_create: true,
    labels: carrierLabels(i.fleetId, i.token),
    ssh_keys: i.sshKeys.providerIds.map((id) => numericId(id, "SSH key")),
    firewalls: i.firewallIds.map((id) => ({
      firewall: numericId(id, "firewall"),
    })),
  };
  if (userData !== undefined) body.user_data = userData;
  if (i.reservedIp !== undefined) {
    body.public_net = {
      enable_ipv4: true,
      enable_ipv6: true,
      ipv4: numericId(i.reservedIp.providerId, "Primary IP"),
    };
  }
  return kind.createOnce(ctx, i.fleetId, i.token, async () => {
    const reply = await call(ctx, "POST", "/servers", {
      body,
      ...(userData === undefined ? {} : { secrets: [userData] }),
    });
    return mapServer(objectIn(reply, "server"));
  });
}

export const servers: FleetAdapter["servers"] = {
  create,
  get: kind.get,
  list: kind.list,
  findByToken: kind.findByToken,
  delete: kind.delete,
  /** `off` is a graceful (ACPI) shutdown, not a hard poweroff. */
  async power(ctx, id, action) {
    const path = `/servers/${numericId(id, "server")}/actions/${POWER[action]}`;
    await call(ctx, "POST", path);
  },
  setCarrier: kind.setCarrier,
};
