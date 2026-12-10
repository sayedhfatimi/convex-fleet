import { nameWithCarrier, parseCarrier } from "../../shared/tokens.js";
import { type FirewallRule, FleetError } from "../../shared/types.js";
import type {
  AdapterContext,
  CreateFirewallInput,
  FirewallRules,
  FleetAdapter,
  ListFilter,
  Page,
  ProviderFirewall,
} from "../types.js";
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

/**
 * A firewall can't be named in a droplet create; it applies to droplets
 * carrying a tag it selects (≤5 tags per firewall, per the audit). Each
 * firewall gets its own selector tag, `convex-fleet-fw-<its row token>`
 * (tag names allow `[A-Za-z0-9_\-:]`, ≤255 characters).
 */
export const SELECTOR_PREFIX = "convex-fleet-fw-";

/** Pages read by `findByToken` before it gives up, with a warning. */
const FIND_CAP = 10;

const EVERYWHERE = ["0.0.0.0/0", "::/0"];

/**
 * Without declared outbound rules a DigitalOcean firewall blocks all
 * outbound traffic (it permits only what a rule allows), where the other
 * providers let it all out. So an absent `outbound` sends the allow-all
 * rules DigitalOcean's control panel creates by default.
 */
const ALLOW_ALL_OUT: FirewallRule[] = [
  { protocol: "tcp", sources: EVERYWHERE },
  { protocol: "udp", sources: EVERYWHERE },
  { protocol: "icmp", sources: EVERYWHERE },
];

type RawRule = {
  protocol: string;
  ports?: string;
  sources?: { addresses?: string[] };
  destinations?: { addresses?: string[] };
};

export type RawFirewall = {
  id: string;
  name: string;
  created_at?: string;
  droplet_ids?: number[] | null;
  tags?: string[] | null;
  inbound_rules?: RawRule[] | null;
  outbound_rules?: RawRule[] | null;
};

/**
 * One rule: `ports` is a port, a range, or `"0"` for all ports (the
 * firewall_rule model). ICMP has no ports, so none are sent (godo's
 * `omitempty`; the model marks `ports` required, so this is to be proven
 * in Task 19).
 */
function toRule(r: FirewallRule, dir: "sources" | "destinations"): RawRule {
  const rule: RawRule = { protocol: r.protocol };
  if (r.protocol !== "icmp") rule.ports = r.ports ?? "0";
  rule[dir] = { addresses: [...r.sources] };
  return rule;
}

function rulesBody(rules: FirewallRules) {
  return {
    inbound_rules: rules.inbound.map((r) => toRule(r, "sources")),
    outbound_rules: (rules.outbound ?? ALLOW_ALL_OUT).map((r) =>
      toRule(r, "destinations"),
    ),
  };
}

function toFirewall(f: RawFirewall): ProviderFirewall {
  const fw: ProviderFirewall = {
    providerId: f.id,
    name: f.name,
    carrier: parseCarrier(f.name),
    tags: [...(f.tags ?? [])],
  };
  const createdAt = timeOf(f.created_at);
  if (createdAt !== undefined) fw.createdAt = createdAt;
  return fw;
}

export function getRawFirewall(
  ctx: AdapterContext,
  id: string,
): Promise<{ firewall: RawFirewall }> {
  return api(ctx, "GET", `/firewalls/${seg(id)}`);
}

/**
 * The selector tag a firewall applies through. One this fleet made carries
 * exactly one; a firewall with none can't be attached by tag.
 */
export function selectorOf(f: RawFirewall): string {
  const tags = (f.tags ?? []).filter((t) => t.startsWith(SELECTOR_PREFIX));
  if (tags.length !== 1) {
    throw new FleetError(
      "VALIDATION",
      "this firewall does not select exactly one fleet tag, so it can't be attached",
    );
  }
  return tags[0] as string;
}

export const firewalls: NonNullable<FleetAdapter["firewalls"]> = {
  async create(ctx: AdapterContext, i: CreateFirewallInput) {
    const name = nameWithCarrier(i.name, i.fleetId, i.token);
    const selector = `${SELECTOR_PREFIX}${i.token}`;
    // A firewall may name only tags that exist (existing_tags_array).
    await api(ctx, "POST", "/tags", { body: { name: selector } });
    const { firewall } = await api<{ firewall: RawFirewall }>(
      ctx,
      "POST",
      "/firewalls",
      { body: { name, ...rulesBody(i), tags: [selector] } },
    );
    return toFirewall(firewall);
  },

  /** PUT replaces the whole firewall, so its name, droplets and tags are sent back. */
  async update(ctx: AdapterContext, id: string, rules: FirewallRules) {
    const { firewall } = await getRawFirewall(ctx, id);
    await api(ctx, "PUT", `/firewalls/${seg(id)}`, {
      body: {
        name: firewall.name,
        ...rulesBody(rules),
        droplet_ids: firewall.droplet_ids ?? [],
        tags: firewall.tags ?? [],
      },
    });
  },

  async attach(ctx: AdapterContext, id: string, serverId: string) {
    numericId(serverId, "droplet");
    const { firewall } = await getRawFirewall(ctx, id);
    await api(ctx, "POST", `/tags/${seg(selectorOf(firewall))}/resources`, {
      body: tagResources(serverId, "droplet"),
    });
  },

  async detach(ctx: AdapterContext, id: string, serverId: string) {
    numericId(serverId, "droplet");
    const { firewall } = await getRawFirewall(ctx, id);
    await api(ctx, "DELETE", `/tags/${seg(selectorOf(firewall))}/resources`, {
      body: tagResources(serverId, "droplet"),
    });
  },

  async get(ctx: AdapterContext, id: string) {
    const got = await orNull(getRawFirewall(ctx, id));
    return got === null ? null : toFirewall(got.firewall);
  },

  async list(
    ctx: AdapterContext,
    f: ListFilter,
  ): Promise<Page<ProviderFirewall>> {
    const page = await listPage<RawFirewall>(
      ctx,
      "/firewalls",
      "firewalls",
      f.cursor,
    );
    return { ...page, items: page.items.map(toFirewall) };
  },

  async findByToken(ctx: AdapterContext, token: string) {
    const all = await allPages(
      ctx,
      FIND_CAP,
      (cursor) => listPage<RawFirewall>(ctx, "/firewalls", "firewalls", cursor),
      { complete: "GET /firewalls by token" },
    );
    const hit = all.find((f) => parseCarrier(f.name)?.token === token);
    return hit === undefined ? null : toFirewall(hit);
  },

  /** Deletes the firewall, then its selector tag once no droplet carries it. */
  async delete(ctx: AdapterContext, id: string) {
    const got = await orNull(getRawFirewall(ctx, id));
    await api(ctx, "DELETE", `/firewalls/${seg(id)}`);
    await dropEmptyTags(ctx, got?.firewall.tags ?? [], SELECTOR_PREFIX);
  },
};
