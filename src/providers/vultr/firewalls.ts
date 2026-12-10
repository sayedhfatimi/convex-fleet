import {
  carrierToken,
  nameWithCarrier,
  parseCarrier,
  stripCarrier,
} from "../../shared/tokens.js";
import { type FirewallRule, FleetError } from "../../shared/types.js";
import type {
  AdapterContext,
  FleetAdapter,
  ProviderFirewall,
} from "../types.js";
import {
  call,
  getOrNull,
  listAll,
  page,
  textWithCarrier,
  timeOf,
} from "./http.js";
import type { VultrInstance } from "./servers.js";

/** A Vultr firewall group (create-, get-, list-firewall-groups). Groups are account-wide. */
type VultrFirewallGroup = {
  id: string;
  description: string;
  date_created?: string;
};

/** A Vultr firewall rule: inbound only, one subnet each (list-firewall-group-rules). */
type VultrRule = {
  id: number;
  ip_type: string;
  protocol: string;
  port?: string;
  subnet: string;
  subnet_size: number;
};

/** What a rule create sends (post-firewalls-firewall-group-id-rules). */
type RuleBody = {
  ip_type: "v4" | "v6";
  protocol: string;
  port?: string;
  subnet: string;
  subnet_size: number;
};

/**
 * The carrier is the description's end; the name is the description
 * without it (Vultr groups have no other name).
 */
function toFirewall(g: VultrFirewallGroup): ProviderFirewall {
  const description = g.description ?? "";
  const out: ProviderFirewall = {
    providerId: g.id,
    name: stripCarrier(description),
    carrier: parseCarrier(description),
  };
  const createdAt = timeOf(g.date_created);
  if (createdAt !== undefined) out.createdAt = createdAt;
  return out;
}

const V4 =
  /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const V6 = /^[0-9a-fA-F:.]*:[0-9a-fA-F:.]*$/;
const PORTS = /^(\d{1,5})(?:-(\d{1,5}))?$/;

function invalid(message: string): FleetError {
  return new FleetError("VALIDATION", message);
}

/**
 * The declared rules as Vultr rule bodies, one per source CIDR. Vultr takes a
 * port range as `a:b`; a TCP or UDP rule with no ports is every port
 * (`1:65535`, unverified, Task 19); ICMP takes no port.
 */
export function ruleBodies(rules: readonly FirewallRule[]): RuleBody[] {
  const out: RuleBody[] = [];
  for (const rule of rules) {
    let port: string | undefined;
    if (rule.protocol === "icmp") {
      if (rule.ports !== undefined)
        throw invalid("an icmp rule takes no ports");
    } else if (rule.ports === undefined) {
      port = "1:65535";
    } else {
      const m = PORTS.exec(rule.ports);
      const lo = Number(m?.[1]);
      const hi = m?.[2] === undefined ? lo : Number(m[2]);
      if (!m || lo < 1 || hi > 65535 || hi < lo) {
        throw invalid(
          `a port is 1 to 65535, or a range a-b: not ${rule.ports}`,
        );
      }
      port = m[2] === undefined ? `${lo}` : `${lo}:${hi}`;
    }
    for (const source of rule.sources) {
      const [address = "", size, ...rest] = source.split("/");
      const v4 = V4.test(address);
      const v6 = !v4 && V6.test(address);
      const max = v4 ? 32 : 128;
      const bits = size === undefined ? max : Number(size);
      if (
        (!v4 && !v6) ||
        rest.length > 0 ||
        (size !== undefined && !/^\d{1,3}$/.test(size)) ||
        bits > max
      ) {
        throw invalid(`a source is an IPv4 or IPv6 CIDR: not ${source}`);
      }
      out.push({
        ip_type: v4 ? "v4" : "v6",
        protocol: rule.protocol,
        ...(port === undefined ? {} : { port }),
        subnet: address,
        subnet_size: bits,
      });
    }
  }
  return out;
}

const keyOf = (r: {
  ip_type: string;
  protocol: string;
  port?: string;
  subnet: string;
  subnet_size: number;
}) =>
  [
    r.ip_type,
    r.protocol.toLowerCase(),
    r.port ?? "",
    `${r.subnet}/${r.subnet_size}`,
  ].join("|");

function refuseOutbound(outbound: readonly FirewallRule[] | undefined): void {
  if (outbound !== undefined && outbound.length > 0) {
    throw new FleetError(
      "CAPABILITY",
      "this provider's firewall groups have inbound rules only",
      "firewalls.outbound",
    );
  }
}

export function firewalls(): NonNullable<FleetAdapter["firewalls"]> {
  const path = (id: string) => `/firewalls/${encodeURIComponent(id)}`;
  const addRule = (ctx: AdapterContext, id: string, body: RuleBody) =>
    call(ctx, "POST", `${path(id)}/rules`, { body });

  return {
    async create(ctx, i) {
      refuseOutbound(i.outbound);
      const bodies = ruleBodies(i.inbound);
      const description = nameWithCarrier(i.name, i.fleetId, i.token);
      const reply = await call<{ firewall_group: VultrFirewallGroup }>(
        ctx,
        "POST",
        "/firewalls",
        { body: { description } },
      );
      const group = reply.firewall_group;
      try {
        for (const body of bodies) await addRule(ctx, group.id, body);
      } catch (e) {
        // Rules are separate calls: a group left half-ruled is deleted (it
        // carries our carrier, so the sweep would find it if this fails too).
        await call(ctx, "DELETE", path(group.id)).catch(() => {});
        throw e;
      }
      return toFirewall(group);
    },

    /** Adds the missing rules first, then deletes the extra ones, so no gap opens. */
    async update(ctx, id, rules) {
      refuseOutbound(rules.outbound);
      const wanted = ruleBodies(rules.inbound);
      const existing = await listAll<VultrRule>(
        ctx,
        `${path(id)}/rules`,
        "firewall_rules",
      );
      const have = new Set(existing.map(keyOf));
      const want = new Set(wanted.map(keyOf));
      for (const body of wanted) {
        if (!have.has(keyOf(body))) {
          await addRule(ctx, id, body);
          have.add(keyOf(body));
        }
      }
      for (const rule of existing) {
        if (!want.has(keyOf(rule))) {
          await call(ctx, "DELETE", `${path(id)}/rules/${rule.id}`);
        }
      }
    },

    async attach(ctx, id, serverId) {
      await call(ctx, "PATCH", `/instances/${encodeURIComponent(serverId)}`, {
        body: { firewall_group_id: id },
      });
    },

    /**
     * Clears the instance's group, only when it is this group. An empty
     * `firewall_group_id` detaching is unverified (Task 19).
     */
    async detach(ctx, id, serverId) {
      const instancePath = `/instances/${encodeURIComponent(serverId)}`;
      const { instance } = await call<{ instance: VultrInstance }>(
        ctx,
        "GET",
        instancePath,
      );
      if (instance.firewall_group_id !== id) return;
      await call(ctx, "PATCH", instancePath, {
        body: { firewall_group_id: "" },
      });
    },

    async get(ctx, id) {
      const reply = await getOrNull<{ firewall_group: VultrFirewallGroup }>(
        ctx,
        path(id),
      );
      return reply === null ? null : toFirewall(reply.firewall_group);
    },

    async list(ctx, f) {
      const p = await page<VultrFirewallGroup>(
        ctx,
        "/firewalls",
        "firewall_groups",
        f.cursor,
      );
      return { ...p, items: p.items.map(toFirewall) };
    },

    async findByToken(ctx, token) {
      const all = await listAll<VultrFirewallGroup>(
        ctx,
        "/firewalls",
        "firewall_groups",
      );
      for (const g of all) {
        const fw = toFirewall(g);
        if (fw.carrier?.token === token) return fw;
      }
      return null;
    },

    async delete(ctx, id) {
      await call(ctx, "DELETE", path(id));
    },

    async setCarrier(ctx, id, fleetId, token) {
      carrierToken(fleetId, token);
      const { firewall_group } = await call<{
        firewall_group: VultrFirewallGroup;
      }>(ctx, "GET", path(id));
      await call(ctx, "PUT", path(id), {
        body: {
          description: textWithCarrier(
            firewall_group.description ?? "",
            fleetId,
            token,
          ),
        },
      });
    },
  };
}
