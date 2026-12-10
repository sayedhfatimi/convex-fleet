import type {
  FirewallRule,
  FirewallRules,
  FleetAdapter,
  ProviderFirewall,
} from "../types.js";
import {
  assertLabel,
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

/**
 * Cloud Firewalls (`/networking/firewalls`). They are account-wide (no
 * location), carry the carrier in `tags`, and attach at create through the
 * instance's `firewall_id`; `attach`/`detach` add and remove a `linode`
 * device afterwards.
 */
type Firewall = {
  id: number;
  label: string;
  tags?: string[];
  created?: string;
};

type Device = {
  id: number;
  entity: {
    id: number;
    type: string;
    parent_entity?: { id: number; type: string } | null;
  };
};

function toFirewall(f: Firewall): ProviderFirewall {
  const createdAt = parseTime(f.created);
  return {
    providerId: String(f.id),
    name: f.label,
    carrier: tagCarrier(f.tags),
    ...(f.tags === undefined ? {} : { tags: f.tags }),
    ...(createdAt === undefined ? {} : { createdAt }),
  };
}

/**
 * A firewall label: 3 to 32 characters, unique on the account. The app's
 * name (cut to 15 characters, no trailing hyphen) and the row's token, so
 * two fleets declaring the same firewall never collide.
 */
function firewallLabel(name: string, token: string): string {
  return `${name.slice(0, 15).replace(/-+$/, "")}-${token}`;
}

/** One fleet rule as a Linode rule: an allow-list entry. */
function toRule(r: FirewallRule) {
  const ipv4 = r.sources.filter((s) => !s.includes(":"));
  const ipv6 = r.sources.filter((s) => s.includes(":"));
  return {
    action: "ACCEPT",
    protocol: r.protocol.toUpperCase(),
    // `ports` is refused for ICMP; absent, a TCP or UDP rule covers all ports.
    ...(r.protocol !== "icmp" && r.ports !== undefined
      ? { ports: r.ports }
      : {}),
    // Each list must be absent or non-empty.
    addresses: {
      ...(ipv4.length > 0 ? { ipv4 } : {}),
      ...(ipv6.length > 0 ? { ipv6 } : {}),
    },
  };
}

/**
 * Inbound is drop-by-default with the declared rules accepted. Outbound is
 * open when no outbound rules are declared, and drop-by-default with them
 * accepted when they are.
 */
function rulesBody(rules: FirewallRules) {
  return {
    inbound: rules.inbound.map(toRule),
    inbound_policy: "DROP",
    outbound: (rules.outbound ?? []).map(toRule),
    outbound_policy: rules.outbound === undefined ? "ACCEPT" : "DROP",
  };
}

const PATH = "/networking/firewalls";

export function firewalls(): NonNullable<FleetAdapter["firewalls"]> {
  return {
    async create(ctx, i) {
      const tags = carrierTags(i.fleetId, i.token);
      const label = firewallLabel(i.name, i.token);
      assertLabel(label, "a firewall name", 32);
      const f = await call<Firewall>(ctx, "POST", PATH, {
        body: {
          label,
          tags,
          rules: rulesBody(i),
        },
      });
      return toFirewall(f);
    },

    async update(ctx, id, rules) {
      await call(ctx, "PUT", `${PATH}/${numericId(id, "firewall")}/rules`, {
        body: rulesBody(rules),
      });
    },

    async attach(ctx, id, serverId) {
      // A `linode` device. Unverified for Linodes on Linode interfaces, whose
      // firewalls attach per interface (`linode_interface`): Task 19.
      await call(ctx, "POST", `${PATH}/${numericId(id, "firewall")}/devices`, {
        body: { id: numericId(serverId, "server"), type: "linode" },
      });
    },

    async detach(ctx, id, serverId) {
      const linode = numericId(serverId, "server");
      const devices = await listAll<Device>(
        ctx,
        `${PATH}/${numericId(id, "firewall")}/devices`,
      );
      // The Linode itself, or one of its Linode interfaces.
      const mine = devices.filter(
        (d) =>
          (d.entity.type === "linode" && d.entity.id === linode) ||
          (d.entity.type === "linode_interface" &&
            d.entity.parent_entity?.id === linode),
      );
      for (const d of mine) {
        await call(
          ctx,
          "DELETE",
          `${PATH}/${numericId(id, "firewall")}/devices/${numericId(String(d.id), "device")}`,
        );
      }
    },

    async get(ctx, id) {
      const f = await getOrNull<Firewall>(
        ctx,
        `${PATH}/${numericId(id, "firewall")}`,
      );
      return f === null ? null : toFirewall(f);
    },

    async list(ctx, f) {
      const page = await listPage<Firewall>(ctx, PATH, f.cursor);
      return { ...page, items: page.items.map(toFirewall) };
    },

    async findByToken(ctx, token) {
      const all = await listAll<Firewall>(ctx, PATH, tokenFilter(token), {
        complete: true,
      });
      return (
        all.map(toFirewall).find((f) => f.carrier?.token === token) ?? null
      );
    },

    /** Deletes the firewall, then its token tag once nothing carries it (never the fleet tag). */
    async delete(ctx, id) {
      const path = `${PATH}/${numericId(id, "firewall")}`;
      const got = await getOrNull<{ tags?: string[] }>(ctx, path);
      await call(ctx, "DELETE", path);
      await dropEmptyTags(ctx, got?.tags ?? []);
    },

    async setCarrier(ctx, id, fleetId, token) {
      withCarrier([], fleetId, token); // validates before any request
      const path = `${PATH}/${numericId(id, "firewall")}`;
      const f = await call<Firewall>(ctx, "GET", path);
      await call(ctx, "PUT", path, {
        body: { tags: withCarrier(f.tags, fleetId, token) },
      });
    },
  };
}
