import { isProviderCallError } from "../../shared/classify.js";
import { carrierFromLabels, nameWithCarrier } from "../../shared/tokens.js";
import { FleetError } from "../../shared/types.js";
import type {
  FirewallRule,
  FirewallRules,
  FleetAdapter,
  ProviderFirewall,
} from "../types.js";
import {
  call,
  carrierLabels,
  idOf,
  type Json,
  labelsOf,
  numericId,
  objectIn,
  str,
  timeOf,
} from "./http.js";
import { labelledKind } from "./resource.js";

/** A firewall as the adapter returns it (firewalls are global). */
export function mapFirewall(raw: Json): ProviderFirewall {
  const labels = labelsOf(raw.labels);
  const createdAt = timeOf(raw.created);
  return {
    providerId: idOf(raw.id),
    name: str(raw.name) ?? "",
    carrier: carrierFromLabels(labels),
    labels,
    ...(createdAt === undefined ? {} : { createdAt }),
  };
}

/**
 * One rule as Hetzner's rule object. `port` applies to tcp and udp only:
 * absent means every port, sent as the full range; icmp takes none.
 */
function toRule(rule: FirewallRule, direction: "in" | "out"): Json {
  const out: Json = { direction, protocol: rule.protocol };
  if (rule.protocol === "icmp") {
    if (rule.ports !== undefined) {
      throw new FleetError("VALIDATION", "an icmp rule takes no ports");
    }
  } else {
    out.port = rule.ports ?? "1-65535";
  }
  out[direction === "in" ? "source_ips" : "destination_ips"] = rule.sources;
  return out;
}

/**
 * The rules as Hetzner takes them. Without out rules Hetzner allows all
 * outbound traffic, so `outbound: []` (deny all) has no form here: it is
 * `CAPABILITY`, before any request. (A rule to a destination that matches
 * nothing would block the rest, but Hetzner documents no deny-all.)
 */
function toRules(r: FirewallRules): Json[] {
  if (r.outbound !== undefined && r.outbound.length === 0) {
    throw new FleetError(
      "CAPABILITY",
      "Hetzner firewalls can't deny all outbound traffic: with no outbound rules, all outbound is allowed",
      "firewalls.outbound",
    );
  }
  return [
    ...r.inbound.map((rule) => toRule(rule, "in")),
    ...(r.outbound ?? []).map((rule) => toRule(rule, "out")),
  ];
}

const kind = labelledKind({
  path: "/firewalls",
  one: "firewall",
  many: "firewalls",
  what: "firewall",
  map: mapFirewall,
});

const fwPath = (id: string) => `/firewalls/${numericId(id, "firewall")}`;
const serverRef = (serverId: string) => [
  { type: "server", server: { id: numericId(serverId, "server") } },
];

export const firewalls: NonNullable<FleetAdapter["firewalls"]> = {
  async create(ctx, i) {
    const body = {
      // Names are unique per project: the carrier makes a retried create's
      // 409 answerable by token, and keeps fleets sharing a project apart.
      name: nameWithCarrier(i.name, i.fleetId, i.token),
      labels: carrierLabels(i.fleetId, i.token),
      rules: toRules(i),
    };
    return kind.createOnce(ctx, i.fleetId, i.token, async () =>
      mapFirewall(
        objectIn(await call(ctx, "POST", "/firewalls", { body }), "firewall"),
      ),
    );
  },
  async update(ctx, id, rules) {
    const body = { rules: toRules(rules) };
    await call(ctx, "POST", `${fwPath(id)}/actions/set_rules`, { body });
  },
  async attach(ctx, id, serverId) {
    const body = { apply_to: serverRef(serverId) };
    try {
      await call(ctx, "POST", `${fwPath(id)}/actions/apply_to_resources`, {
        body,
      });
    } catch (e) {
      // Documented for this action (API reference, Firewall Actions,
      // "Apply to Resources"): 422 `firewall_already_applied`, "Firewall is
      // already applied to resource". An attach retried after its reply
      // was lost lands here: it is done. Unverified live.
      if (isProviderCallError(e) && e.code === "firewall_already_applied") {
        return;
      }
      throw e;
    }
  },
  async detach(ctx, id, serverId) {
    const body = { remove_from: serverRef(serverId) };
    await call(ctx, "POST", `${fwPath(id)}/actions/remove_from_resources`, {
      body,
    });
  },
  get: kind.get,
  list: kind.list,
  findByToken: kind.findByToken,
  delete: kind.delete,
  setCarrier: kind.setCarrier,
};
