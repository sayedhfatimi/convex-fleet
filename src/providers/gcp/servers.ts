import { encodeBootScript } from "../../shared/bootScript.js";
import { isProviderCallError } from "../../shared/classify.js";
import {
  carrierFromLabels,
  carrierToken,
  GCP_LABEL_FLEET,
  GCP_LABEL_KEYS,
  GCP_LABEL_TOKEN,
  nameWithCarrier,
} from "../../shared/tokens.js";
import { type Capabilities, FleetError } from "../../shared/types.js";
import type {
  AdapterContext,
  CreateServerInput,
  FleetAdapter,
  ListFilter,
  Page,
  ProviderServer,
  ServerState,
} from "../types.js";
import { classify } from "./errors.js";
import {
  aggregatedPage,
  allPages,
  compute,
  gcpName,
  lastSegment,
  listPage,
  networkOf,
  orNull,
  regionOf,
  regionOfLocation,
  seg,
  timeOf,
  zoneOf,
} from "./http.js";
import { nameOf, parseServerId, serverId } from "./ids.js";
import {
  afterAccepted,
  beforeInsert,
  type Operation,
  settle,
} from "./operations.js";

/** The user an inline SSH key logs in as (GCE images refuse root over SSH). */
export const SSH_USER = "fleet";

/** Pages `findByToken` reads; the label filter leaves one instance. */
const FIND_CAP = 3;

/** Pages an unfiltered token lookup reads (500 instances a page). */
const SCAN_CAP = 20;

type AccessConfig = { natIP?: string; externalIpv6?: string };

export type RawInstance = {
  id?: string;
  name: string;
  zone?: string;
  machineType?: string;
  status?: string;
  creationTimestamp?: string;
  labels?: Record<string, string> | null;
  labelFingerprint?: string;
  tags?: { items?: string[] | null; fingerprint?: string } | null;
  disks?: { boot?: boolean; source?: string }[] | null;
  networkInterfaces?:
    | {
        accessConfigs?: AccessConfig[] | null;
        ipv6AccessConfigs?: AccessConfig[] | null;
      }[]
    | null;
};

/** The Instance resource's `status` enum. */
const STATE: Record<string, ServerState> = {
  PROVISIONING: "pending",
  STAGING: "pending",
  PENDING: "pending",
  RUNNING: "running",
  TERMINATED: "off",
  STOPPED: "off",
};

export function toServer(r: RawInstance): ProviderServer {
  const labels = { ...(r.labels ?? {}) };
  const zone = lastSegment(r.zone) ?? "";
  const server: ProviderServer = {
    providerId: serverId(zone, r.name),
    name: r.name,
    location: zone,
    serverType: lastSegment(r.machineType) ?? "",
    state:
      r.status !== undefined && Object.hasOwn(STATE, r.status)
        ? (STATE[r.status] as ServerState)
        : "other",
    carrier: carrierFromLabels(labels, GCP_LABEL_KEYS),
    labels,
  };
  const nic = r.networkInterfaces?.[0];
  const ipv4 = nic?.accessConfigs?.[0]?.natIP;
  if (ipv4 !== undefined) server.ipv4 = ipv4;
  const ipv6 = nic?.ipv6AccessConfigs?.[0]?.externalIpv6;
  if (ipv6 !== undefined) server.ipv6 = ipv6;
  const createdAt = timeOf(r.creationTimestamp);
  if (createdAt !== undefined) server.createdAt = createdAt;
  return server;
}

/**
 * Series whose machine types take only Hyperdisk boot disks
 * (UNVERIFIED list, from Google's machine-series pages, 2026-12-11).
 */
const HYPERDISK_ONLY = new Set([
  "c4",
  "c4a",
  "c4d",
  "n4",
  "n4a",
  "n4d",
  "h4d",
  "m4",
  "x4",
  "a4",
  "a4x",
]);

function diskTypeFor(serverType: string): string {
  const series = serverType.split("-")[0] ?? "";
  return HYPERDISK_ONLY.has(series) ? "hyperdisk-balanced" : "pd-balanced";
}

/**
 * The boot disk's source: a `projects/<p>/global/images/[family/]<name>`
 * path (a base image `resolveBase` returned), or an own image's name.
 */
function sourceImage(image: string): string {
  const parts = image.split("/");
  if (parts[0] === "projects") {
    const ok =
      (parts.length === 5 || (parts.length === 6 && parts[4] === "family")) &&
      parts[2] === "global" &&
      parts[3] === "images";
    if (!ok) {
      throw new FleetError(
        "VALIDATION",
        "a GCP image is projects/<project>/global/images/<name> or an own image's name",
      );
    }
    for (const p of parts) seg(p, "image path part");
    gcpName(parts[parts.length - 1] as string);
    return image;
  }
  return `global/images/${nameOf(image)}`;
}

/** A network tag (a firewall's selector): a GCP name. */
function networkTag(tag: string): string {
  return gcpName(tag);
}

/** The `ssh-keys` metadata value: one `fleet:<key>` line per key. */
function sshKeysValue(keys: string[]): string {
  return keys
    .map((k) => {
      const key = k.trim();
      if (key === "" || /[\r\n]/.test(key)) {
        throw new FleetError(
          "VALIDATION",
          "an SSH public key is one non-empty line",
        );
      }
      return `${SSH_USER}:${key}`;
    })
    .join("\n");
}

function instancePath(id: string): string {
  const { zone, name } = parseServerId(id);
  return `zones/${zone}/instances/${name}`;
}

function getRaw(ctx: AdapterContext, id: string): Promise<RawInstance> {
  return compute<RawInstance>(ctx, "GET", instancePath(id));
}

/** A subnetwork URL's region and name (`…/regions/<r>/subnetworks/<s>`). */
const SUBNETWORK =
  /\/regions\/([a-z][-a-z0-9]*)\/subnetworks\/([a-z](?:[-a-z0-9]*[a-z0-9])?)$/;

/** A server's network interface, before its access config. */
type Nic = { network: string; subnetwork?: string };

/**
 * The network a server in `zone` goes on, read before the insert.
 * Without the account's `gcp` options, the project's `default` network, as
 * in 0.2.0 (no subnetwork sent; a project without it is `VALIDATION`).
 * With them, `gcp.network`, and a subnetwork in the zone's region:
 * `gcp.subnetworks[region]` if declared, else the only one the network
 * lists there (an auto-mode network has one per region); none, or
 * several, is `VALIDATION` naming `gcp.subnetworks`. A legacy (non-VPC)
 * network lists none, so it is refused here.
 */
async function networkFor(ctx: AdapterContext, zone: string): Promise<Nic> {
  const gcp = ctx.account?.gcp;
  if (gcp === undefined) {
    const got = await orNull(compute(ctx, "GET", "global/networks/default"));
    if (got === null) {
      throw new FleetError(
        "VALIDATION",
        "this GCP project has no `default` network; convex-fleet creates servers only on it",
      );
    }
    return { network: "global/networks/default" };
  }
  const name = networkOf(ctx);
  const network = `global/networks/${name}`;
  const got = await orNull(
    compute<{ subnetworks?: unknown }>(ctx, "GET", network),
  );
  if (got === null) {
    throw new FleetError(
      "VALIDATION",
      `this GCP project has no network "${name}" (gcp.network)`,
    );
  }
  const region = regionOf(zone);
  const declared = gcp.subnetworks?.[region];
  if (declared !== undefined) {
    return {
      network,
      subnetwork: `regions/${region}/subnetworks/${gcpName(declared)}`,
    };
  }
  const listed = (Array.isArray(got.subnetworks) ? got.subnetworks : [])
    .map((url) => (typeof url === "string" ? SUBNETWORK.exec(url) : null))
    .filter((m) => m !== null && m[1] === region)
    .map((m) => m?.[2] as string);
  if (listed.length === 1) {
    return {
      network,
      subnetwork: `regions/${region}/subnetworks/${listed[0]}`,
    };
  }
  throw new FleetError(
    "VALIDATION",
    listed.length === 0
      ? `GCP network "${name}" has no subnetwork in ${region} (a legacy network has none); name one in gcp.subnetworks`
      : `GCP network "${name}" has ${listed.length} subnetworks in ${region}; name one in gcp.subnetworks`,
  );
}

const POWER = { on: "start", off: "stop", reboot: "reset" } as const;

/** The label filter `findByToken` lists with (Compute's `filter`, UNVERIFIED for a hyphenated key). */
export function tokenFilter(token: string): string {
  return `labels.${GCP_LABEL_TOKEN} = "${token}"`;
}

export function makeServers(caps: Capabilities): FleetAdapter["servers"] {
  return {
    /**
     * `instances.insert` in the zone: the carrier as labels (and at the
     * end of the name), each firewall's selector as a network tag, the
     * boot script as metadata `startup-script` (run at every boot), the
     * keys as metadata `ssh-keys`, the reserved IP as the access config's
     * `natIP`, no service account; then the zone operation is waited on,
     * so a capacity or quota refusal is thrown here, and the instance read.
     */
    async create(ctx: AdapterContext, i: CreateServerInput) {
      if (i.sshKeys.providerIds.length > 0) {
        throw new FleetError(
          "CAPABILITY",
          "SSH keys go inline here, not as provider objects",
          "sshKeys",
        );
      }
      const zone = zoneOf(i.location);
      // The pin keeps a create in its address's region; this is the second
      // line, before any request. `i.reservedIp` is what `reservedIps.get`
      // read, so its location is the region.
      if (i.reservedIp !== undefined) {
        const at = regionOfLocation(i.reservedIp.location);
        if (at !== regionOf(zone)) {
          throw new FleetError(
            "VALIDATION",
            `a reserved IP in ${at} can't be bound to a server in ${zone}`,
          );
        }
      }
      const machineType = seg(i.serverType, "server type");
      const name = gcpName(nameWithCarrier(i.name, i.fleetId, i.token));
      const script =
        i.bootScript === undefined
          ? undefined
          : encodeBootScript(i.bootScript, caps.bootScript);
      const metadata: { key: string; value: string }[] = [];
      if (script !== undefined) {
        metadata.push({ key: "startup-script", value: script });
      }
      if (i.sshKeys.inline.length > 0) {
        metadata.push({
          key: "ssh-keys",
          value: sshKeysValue(i.sshKeys.inline),
        });
      }
      const tags = i.firewallIds.map(networkTag);
      const accessConfig: Record<string, string> = {
        type: "ONE_TO_ONE_NAT",
        name: "External NAT",
      };
      if (i.reservedIp !== undefined) accessConfig.natIP = i.reservedIp.ip;
      const body: Record<string, unknown> = {
        name,
        machineType: `zones/${zone}/machineTypes/${machineType}`,
        disks: [
          {
            boot: true,
            autoDelete: true,
            initializeParams: {
              sourceImage: sourceImage(i.image),
              diskType: `zones/${zone}/diskTypes/${diskTypeFor(machineType)}`,
            },
          },
        ],
        // Set once the network is read, below (in this key's place).
        networkInterfaces: [],
        labels: { [GCP_LABEL_FLEET]: i.fleetId, [GCP_LABEL_TOKEN]: i.token },
        serviceAccounts: [],
      };
      if (tags.length > 0) body.tags = { items: [...new Set(tags)] };
      if (metadata.length > 0) body.metadata = { items: metadata };
      try {
        const nic = await networkFor(ctx, zone);
        body.networkInterfaces = [{ ...nic, accessConfigs: [accessConfig] }];
      } catch (e) {
        throw beforeInsert(e, classify);
      }
      const secrets = i.bootScript === undefined ? [] : [i.bootScript];
      const op = await compute<Operation>(
        ctx,
        "POST",
        `zones/${zone}/instances`,
        { body, secrets },
      );
      // Accepted: the operation's own error is a refusal (settle throws
      // it); anything else from here on leaves the create ambiguous.
      await settle(ctx, op, secrets);
      try {
        return toServer(await getRaw(ctx, serverId(zone, name)));
      } catch (e) {
        throw afterAccepted(e, `the insert of ${name}`);
      }
    },

    async get(ctx: AdapterContext, id: string) {
      const got = await orNull(getRaw(ctx, id));
      return got === null ? null : toServer(got);
    },

    /** Zonal with a location; else one aggregated listing of every zone. */
    async list(
      ctx: AdapterContext,
      f: ListFilter,
    ): Promise<Page<ProviderServer>> {
      const page =
        f.location === undefined
          ? await aggregatedPage<RawInstance>(
              ctx,
              "aggregated/instances",
              "instances",
              f.cursor,
            )
          : await listPage<RawInstance>(
              ctx,
              `zones/${zoneOf(f.location)}/instances`,
              f.cursor,
            );
      return { ...page, items: page.items.map(toServer) };
    },

    /**
     * One aggregated listing filtered on the token label, matched exactly.
     * The filter's syntax for a hyphenated label key is UNVERIFIED: if
     * Google refuses it (400), the listing is read unfiltered, up to
     * `SCAN_CAP` pages, and matched here.
     */
    async findByToken(ctx: AdapterContext, token: string, location?: string) {
      carrierToken("a", token);
      const read = (cap: number, query: Record<string, string>) =>
        allPages(
          ctx,
          cap,
          (cursor) =>
            aggregatedPage<RawInstance>(
              ctx,
              "aggregated/instances",
              "instances",
              cursor,
              { query },
            ),
          { complete: "GET aggregated/instances by token" },
        );
      // The unfiltered scan also runs when the filter finds nothing: a
      // filter Google accepts but reads otherwise must not turn a server
      // that exists into "not found".
      let all: RawInstance[] = [];
      try {
        all = await read(FIND_CAP, { filter: tokenFilter(token) });
      } catch (e) {
        if (!isProviderCallError(e) || e.status !== 400) throw e;
      }
      if (!all.some((r) => r.labels?.[GCP_LABEL_TOKEN] === token)) {
        all = await read(SCAN_CAP, {});
      }
      const hit = all
        .map(toServer)
        .find(
          (s) =>
            s.carrier?.token === token &&
            (location === undefined || s.location === location),
        );
      return hit ?? null;
    },

    /**
     * Waits on the delete's zone operation, so a server reads as deleted
     * only once it is: until then it holds its reserved IP, and binding
     * the IP to a new server is refused (found live, Task 13). A wait that
     * runs out is transient: the component tries the delete again.
     */
    async delete(ctx: AdapterContext, id: string) {
      const op = await compute<Operation>(ctx, "DELETE", instancePath(id));
      await settle(ctx, op);
    },

    /** `start`, `stop` (a clean shutdown, then off) and `reset` (a hard reset). */
    async power(ctx: AdapterContext, id: string, action) {
      await compute(ctx, "POST", `${instancePath(id)}/${POWER[action]}`);
    },

    /** The two carrier labels, set with the label fingerprint, keeping the others. */
    async setCarrier(
      ctx: AdapterContext,
      id: string,
      fleetId: string,
      token: string,
    ) {
      carrierToken(fleetId, token);
      const raw = await getRaw(ctx, id);
      await compute(ctx, "POST", `${instancePath(id)}/setLabels`, {
        body: {
          labels: {
            ...(raw.labels ?? {}),
            [GCP_LABEL_FLEET]: fleetId,
            [GCP_LABEL_TOKEN]: token,
          },
          labelFingerprint: raw.labelFingerprint,
        },
      });
    },
  };
}
