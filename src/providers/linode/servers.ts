import { encodeBootScript } from "../../shared/bootScript.js";
import { nameWithCarrier } from "../../shared/tokens.js";
import { type Capabilities, FleetError } from "../../shared/types.js";
import type {
  AdapterContext,
  CreateServerInput,
  FleetAdapter,
  ProviderServer,
  ServerState,
} from "../types.js";
import {
  assertLabel,
  type CallOptions,
  call,
  carrierTags,
  getOrNull,
  listAll,
  listPage,
  numericId,
  parseTime,
  tagCarrier,
  tokenFilter,
  withCarrier,
} from "./http.js";
import { dropEmptyTags } from "./tags.js";

/** The fields of a Linode (instance) the adapter reads. */
type Linode = {
  id: number;
  label: string;
  region: string;
  type: string;
  status: string;
  ipv4?: string[];
  ipv6?: string | null;
  tags?: string[];
  created?: string;
};

const STATE: Readonly<Record<string, ServerState>> = {
  running: "running",
  offline: "off",
  stopped: "off",
  provisioning: "pending",
  booting: "pending",
  deleting: "deleting",
};

function stateOf(status: string): ServerState {
  return Object.hasOwn(STATE, status)
    ? (STATE[status] as ServerState)
    : "other";
}

const PRIVATE_V4 =
  /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;

export function toServer(l: Linode): ProviderServer {
  const ipv4 = (l.ipv4 ?? []).find((ip) => !PRIVATE_V4.test(ip));
  // `ipv6` is the SLAAC address as `<address>/128`, or null.
  const ipv6 = typeof l.ipv6 === "string" ? l.ipv6.split("/")[0] : undefined;
  const createdAt = parseTime(l.created);
  return {
    providerId: String(l.id),
    name: l.label,
    location: l.region,
    serverType: l.type,
    state: stateOf(l.status),
    ...(ipv4 === undefined ? {} : { ipv4 }),
    ...(ipv6 ? { ipv6 } : {}),
    carrier: tagCarrier(l.tags),
    ...(l.tags === undefined ? {} : { tags: l.tags }),
    ...(createdAt === undefined ? {} : { createdAt }),
  };
}

const PASSWORD_CHARS =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!#%*+-=?@^_";

/**
 * A fresh random root password (40 characters, about 245 bits), for a
 * create with no inline key: Linode needs at least one of `root_pass`,
 * `authorized_keys` or `authorized_users`. Nobody ever learns it: it is
 * never stored, returned or logged, and it is scrubbed from errors.
 */
function randomRootPassword(): string {
  const n = PASSWORD_CHARS.length;
  const limit = 256 - (256 % n); // rejection sampling keeps it uniform
  let out = "";
  while (out.length < 40) {
    for (const byte of crypto.getRandomValues(new Uint8Array(64))) {
      if (byte < limit && out.length < 40) out += PASSWORD_CHARS[byte % n];
    }
  }
  return out;
}

function capability(name: string): FleetError {
  return new FleetError(
    "CAPABILITY",
    `this adapter does not declare ${name}`,
    name,
  );
}

async function create(
  caps: Capabilities,
  ctx: AdapterContext,
  i: CreateServerInput,
): Promise<ProviderServer> {
  // Everything refusable is refused before any request.
  const userData =
    i.bootScript === undefined
      ? undefined
      : encodeBootScript(i.bootScript, caps.bootScript);
  if (i.sshKeys.providerIds.length > 0) throw capability("sshKeys object");
  if (i.firewallIds.length > 1) {
    throw new FleetError(
      "VALIDATION",
      "a server here takes at most one firewall at create",
    );
  }
  if (i.reservedIp !== undefined && i.reservedIp.location !== i.location) {
    throw new FleetError(
      "VALIDATION",
      "a reserved IP binds only to a server in its own location",
    );
  }
  const firewallId =
    i.firewallIds[0] === undefined
      ? -1
      : numericId(i.firewallIds[0], "firewall");
  const label = nameWithCarrier(i.name, i.fleetId, i.token);
  // `nameWithCarrier` takes names Linode refuses (an inner `--`, a leading
  // digit): refused here rather than after the row exists.
  assertLabel(label, "a server name", 64);
  const tags = carrierTags(i.fleetId, i.token);
  const rootPass =
    i.sshKeys.inline.length === 0 ? randomRootPassword() : undefined;

  const body: Record<string, unknown> = {
    region: i.location,
    type: i.serverType,
    image: i.image,
    label,
    tags,
    // Pinned with `firewall_id`: the reference says the top-level
    // `firewall_id` applies to legacy-config interfaces only, and an omitted
    // `interface_generation` follows the account's default. On a
    // Linode-interfaces default the declared firewall could otherwise be
    // ignored (the server would boot without it) or the create refused. The
    // audit's premise ("creates fail without firewall_id under Linode
    // interfaces") does not match the current reference. Task 19 proves this
    // live on an account whose default is Linode interfaces (an account set
    // to `linode_only` refuses `legacy_config` outright: a visible 400,
    // never a silently missing firewall).
    interface_generation: "legacy_config",
    // `-1` attaches none, explicitly.
    firewall_id: firewallId,
  };
  if (i.sshKeys.inline.length > 0) body.authorized_keys = i.sshKeys.inline;
  if (rootPass !== undefined) body.root_pass = rootPass;
  // At most one unassigned reserved IPv4 in the same region (`maxItems: 1`).
  if (i.reservedIp !== undefined) body.ipv4 = [i.reservedIp.ip];
  // Base64 user data through the Metadata service; the location gate
  // (the region's `Metadata` capability) is the caller's, from the catalog.
  if (userData !== undefined) body.metadata = { user_data: userData };

  const secrets = [i.bootScript, userData, rootPass].filter(
    (s): s is string => s !== undefined && s !== "",
  );
  const opts: CallOptions = { body, secrets };
  return toServer(await call<Linode>(ctx, "POST", "/linode/instances", opts));
}

const inLocation = (s: ProviderServer, location?: string) =>
  location === undefined || s.location === location;

const POWER = { on: "boot", off: "shutdown", reboot: "reboot" } as const;

export function servers(caps: Capabilities): FleetAdapter["servers"] {
  return {
    create: (ctx, i) => create(caps, ctx, i),

    async get(ctx, id, location) {
      const l = await getOrNull<Linode>(
        ctx,
        `/linode/instances/${numericId(id, "server")}`,
      );
      if (l === null) return null;
      const s = toServer(l);
      return inLocation(s, location) ? s : null;
    },

    async list(ctx, f) {
      const page = await listPage<Linode>(
        ctx,
        "/linode/instances",
        f.cursor,
        f.location === undefined ? undefined : { region: f.location },
      );
      return { ...page, items: page.items.map(toServer) };
    },

    async findByToken(ctx, token, location) {
      const all = await listAll<Linode>(
        ctx,
        "/linode/instances",
        tokenFilter(token),
        { complete: true },
      );
      return (
        all
          .map(toServer)
          .find((s) => s.carrier?.token === token && inLocation(s, location)) ??
        null
      );
    },

    /** Deletes the Linode, then its token tag once nothing carries it (never the fleet tag). */
    async delete(ctx, id) {
      const path = `/linode/instances/${numericId(id, "server")}`;
      const got = await getOrNull<{ tags?: string[] }>(ctx, path);
      await call(ctx, "DELETE", path);
      await dropEmptyTags(ctx, got?.tags ?? []);
    },

    async power(ctx, id, action) {
      await call(
        ctx,
        "POST",
        `/linode/instances/${numericId(id, "server")}/${POWER[action]}`,
      );
    },

    async setCarrier(ctx, id, fleetId, token) {
      withCarrier([], fleetId, token); // validates before any request
      const path = `/linode/instances/${numericId(id, "server")}`;
      const l = await call<Linode>(ctx, "GET", path);
      // PUT replaces every tag: the others are kept.
      await call(ctx, "PUT", path, {
        body: { tags: withCarrier(l.tags, fleetId, token) },
      });
    },
  };
}
