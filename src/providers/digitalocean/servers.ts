import { encodeBootScript } from "../../shared/bootScript.js";
import {
  carrierFromTags,
  carrierToken,
  fleetTag,
  nameWithCarrier,
  TAG_FLEET_PREFIX,
  TAG_TOKEN_PREFIX,
  tokenTag,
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
import { getRawFirewall, selectorOf } from "./firewalls.js";
import {
  allPages,
  api,
  listPage,
  numericId,
  orNull,
  seg,
  tagResources,
  timeOf,
} from "./http.js";
import { dropEmptyTags } from "./tags.js";

/** Pages `findByToken` reads; the token-tag filter leaves one droplet. */
const FIND_CAP = 3;

type Net = { ip_address?: string; type?: string };

export type RawDroplet = {
  id: number;
  name: string;
  status: string;
  created_at?: string;
  size_slug: string;
  region?: { slug?: string } | null;
  networks?: { v4?: Net[] | null; v6?: Net[] | null } | null;
  tags?: string[] | null;
};

/** The droplet model's status enum: `new`, `active`, `off`, `archive`. */
const STATE: Record<string, ServerState> = {
  new: "pending",
  active: "running",
  off: "off",
};

function publicIp(nets: Net[] | null | undefined): string | undefined {
  return nets?.find((n) => n.type === "public")?.ip_address;
}

export function toServer(d: RawDroplet): ProviderServer {
  const tags = [...(d.tags ?? [])];
  const server: ProviderServer = {
    providerId: String(d.id),
    name: d.name,
    location: d.region?.slug ?? "",
    serverType: d.size_slug,
    state: Object.hasOwn(STATE, d.status)
      ? (STATE[d.status] as ServerState)
      : "other",
    carrier: carrierFromTags(tags),
    tags,
  };
  const ipv4 = publicIp(d.networks?.v4);
  if (ipv4 !== undefined) server.ipv4 = ipv4;
  const ipv6 = publicIp(d.networks?.v6);
  if (ipv6 !== undefined) server.ipv6 = ipv6;
  const createdAt = timeOf(d.created_at);
  if (createdAt !== undefined) server.createdAt = createdAt;
  return server;
}

/** An image id (numeric) or a public image's slug, as the create takes it. */
function imageRef(image: string): number | string {
  return /^\d{1,15}$/.test(image) ? Number(image) : image;
}

/** An SSH key id (numeric) or fingerprint, as the create takes it. */
function keyRef(key: string): number | string {
  return /^\d{1,15}$/.test(key) ? Number(key) : key;
}

function getRawDroplet(
  ctx: AdapterContext,
  id: string,
): Promise<{ droplet: RawDroplet }> {
  return api(ctx, "GET", `/droplets/${numericId(id, "droplet")}`);
}

const POWER = { on: "power_on", off: "power_off", reboot: "reboot" } as const;

export function makeServers(caps: Capabilities): FleetAdapter["servers"] {
  return {
    /**
     * `POST /v2/droplets`: the carrier as tags (and at the end of the
     * name), one selector tag per firewall, the boot script as plain
     * `user_data` (≤64 KiB). The region's `metadata` gate is the caller's
     * (the catalog's `bootScript`).
     */
    async create(ctx: AdapterContext, i: CreateServerInput) {
      if (i.reservedIp !== undefined) {
        throw new FleetError(
          "CAPABILITY",
          "a reserved IP is assigned after the server is ready, not at create",
          "reservedIps.attach",
        );
      }
      if (i.sshKeys.inline.length > 0) {
        throw new FleetError(
          "CAPABILITY",
          "SSH keys are provider objects here, not inline texts",
          "sshKeys",
        );
      }
      const userData =
        i.bootScript === undefined
          ? undefined
          : encodeBootScript(i.bootScript, caps.bootScript);
      const name = nameWithCarrier(i.name, i.fleetId, i.token);
      const tags = [fleetTag(i.fleetId), tokenTag(i.token)];
      // Each firewall's selector tag: one read per firewall, before the
      // create (a failure here creates nothing).
      for (const id of i.firewallIds) {
        const { firewall } = await getRawFirewall(ctx, id);
        const selector = selectorOf(firewall);
        if (!tags.includes(selector)) tags.push(selector);
      }
      const body: Record<string, unknown> = {
        name,
        region: i.location,
        size: i.serverType,
        image: imageRef(i.image),
        ssh_keys: i.sshKeys.providerIds.map(keyRef),
        tags,
      };
      if (userData !== undefined) body.user_data = userData;
      const { droplet } = await api<{ droplet: RawDroplet }>(
        ctx,
        "POST",
        "/droplets",
        {
          body,
          ...(i.bootScript === undefined ? {} : { secrets: [i.bootScript] }),
        },
      );
      return toServer(droplet);
    },

    async get(ctx: AdapterContext, id: string) {
      const got = await orNull(getRawDroplet(ctx, id));
      return got === null ? null : toServer(got.droplet);
    },

    async list(
      ctx: AdapterContext,
      f: ListFilter,
    ): Promise<Page<ProviderServer>> {
      const page = await listPage<RawDroplet>(
        ctx,
        "/droplets",
        "droplets",
        f.cursor,
      );
      const items = page.items
        .map(toServer)
        .filter((s) => f.location === undefined || s.location === f.location);
      return { ...page, items };
    },

    /**
     * Lists by the token tag (`?tag_name=`), then matches the carrier
     * exactly. `droplets_list` documents no 404, so a tag nobody has is
     * taken to list nothing; if the API answers 404 instead, that is a
     * `notFound` here (to be pinned in Task 19).
     */
    async findByToken(ctx: AdapterContext, token: string, location?: string) {
      const tag = tokenTag(token);
      const all = await allPages(
        ctx,
        FIND_CAP,
        (cursor) =>
          listPage<RawDroplet>(ctx, "/droplets", "droplets", cursor, {
            tag_name: tag,
          }),
        { complete: "GET /droplets by token" },
      );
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
     * Deletes the droplet, then its token tag once no resource carries it.
     * Its firewalls' selector tags stay: each goes only with its firewall.
     */
    async delete(ctx: AdapterContext, id: string) {
      const n = numericId(id, "droplet");
      const got = await orNull(
        api<{ droplet: RawDroplet }>(ctx, "GET", `/droplets/${n}`),
      );
      await api(ctx, "DELETE", `/droplets/${n}`);
      await dropEmptyTags(ctx, got?.droplet.tags ?? [], TAG_TOKEN_PREFIX);
    },

    /** `off` is `power_off` (a hard stop that guarantees off; `shutdown` may not). */
    async power(ctx: AdapterContext, id: string, action) {
      await api(ctx, "POST", `/droplets/${numericId(id, "droplet")}/actions`, {
        body: { type: POWER[action] },
      });
    },

    /**
     * Tags an existing droplet with the carrier in place (a tag write
     * only). The new tags go on first and stale fleet or token tags come
     * off after, so a failure between leaves the droplet with an ambiguous
     * carrier (read as none, so FOREIGN, never deletable), never without
     * one. A tag is created before it is assigned; whether creating an
     * existing tag succeeds is unverified (Task 19). Whether adoption may
     * replace another fleet's carrier is the caller's decision (Task 14).
     */
    async setCarrier(
      ctx: AdapterContext,
      id: string,
      fleetId: string,
      token: string,
    ) {
      carrierToken(fleetId, token);
      const { droplet } = await getRawDroplet(ctx, id);
      const have = droplet.tags ?? [];
      const want = [fleetTag(fleetId), tokenTag(token)];
      const resource = tagResources(String(droplet.id), "droplet");
      for (const t of want) {
        if (have.includes(t)) continue;
        await api(ctx, "POST", "/tags", { body: { name: t } });
        await api(ctx, "POST", `/tags/${seg(t)}/resources`, {
          body: resource,
        });
      }
      for (const t of have) {
        const carrierTag =
          t.startsWith(TAG_FLEET_PREFIX) || t.startsWith(TAG_TOKEN_PREFIX);
        if (carrierTag && !want.includes(t)) {
          await api(ctx, "DELETE", `/tags/${seg(t)}/resources`, {
            body: resource,
          });
        }
      }
    },
  };
}
