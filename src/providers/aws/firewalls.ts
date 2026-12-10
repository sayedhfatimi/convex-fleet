import {
  isProviderCallError,
  ProviderCallError,
} from "../../shared/classify.js";
import { nameWithCarrier } from "../../shared/tokens.js";
import { type FirewallRule, FleetError } from "../../shared/types.js";
import { xmlChildText, xmlItems } from "../../shared/xml.js";
import type {
  AdapterContext,
  FirewallRules,
  FleetAdapter,
  ProviderFirewall,
} from "../types.js";
import { classify, isNotFound } from "./errors.js";
import {
  ec2,
  filterParams,
  listParams,
  type Params,
  regionOf,
  tagSpecParams,
} from "./query.js";
import { createCarrierTags, describeInstance } from "./servers.js";
import {
  createdId,
  labelled,
  namedCarrierTags,
  tokenFilter,
  withToken,
} from "./tags.js";

/** DescribeSecurityGroups page size (5 to 1000). */
const PAGE_SIZE = 100;

/**
 * One CIDR rule as EC2 holds it: a protocol (`tcp`, `udp`, `icmp`, `58` for
 * ICMPv6, `-1` for all), a port range (absent for `-1`) and one range.
 * Rules are compared as these atoms, so a declared rule with several
 * sources is several atoms.
 */
type Atom = {
  protocol: string;
  from?: number;
  to?: number;
  cidr: string;
  v6: boolean;
};

/** EC2's default egress rule: every protocol to every IPv4 address. */
const ALLOW_ALL_OUT: Atom = { protocol: "-1", cidr: "0.0.0.0/0", v6: false };

const keyOf = (a: Atom) =>
  `${a.protocol}|${a.from ?? ""}|${a.to ?? ""}|${a.cidr}`;

function badSource(source: string): FleetError {
  return new FleetError(
    "VALIDATION",
    `a firewall source is a CIDR ("203.0.113.0/24", "2001:db8::/32"), not "${source}"`,
  );
}

/** An IPv6 address (no embedded IPv4) as 128 bits, or `undefined`. */
function parseIpv6(addr: string): bigint | undefined {
  if (!/^[0-9a-f:]+$/.test(addr)) return undefined;
  const halves = addr.split("::");
  if (halves.length > 2) return undefined;
  const groupsOf = (part: string | undefined) =>
    part === undefined || part === "" ? [] : part.split(":");
  const head = groupsOf(halves[0]);
  const tail = groupsOf(halves[1]);
  const all = [...head, ...tail];
  if (all.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return undefined;
  if (halves.length === 1 ? all.length !== 8 : all.length > 7) {
    return undefined;
  }
  const groups = [...head, ...Array<string>(8 - all.length).fill("0"), ...tail];
  return groups.reduce((acc, g) => (acc << 16n) | BigInt(`0x${g}`), 0n);
}

/**
 * 128 bits as RFC 5952 text: lower case, no leading zeros, and the longest
 * run of two or more zero groups (the leftmost on a tie) as `::`.
 */
function formatIpv6(value: bigint): string {
  const groups = Array.from({ length: 8 }, (_, i) =>
    Number((value >> BigInt(16 * (7 - i))) & 0xffffn),
  );
  let best = { start: -1, length: 0 };
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > best.length) best = { start: i, length: j - i };
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (best.length < 2) return hex.join(":");
  const left = hex.slice(0, best.start).join(":");
  const right = hex.slice(best.start + best.length).join(":");
  return `${left}::${right}`;
}

/**
 * A source checked and canonicalised the way EC2 stores it, host bits
 * zeroed (`203.0.113.7/24` is stored as `203.0.113.0/24`; IPv6 also in
 * RFC 5952 text), so a declared rule matches the stored one. A bare IP or
 * anything malformed is `VALIDATION`, before any request.
 */
function canonicalCidr(source: string): string {
  const m = /^([^/]+)\/(\d{1,3})$/.exec(source.trim());
  if (!m) throw badSource(source);
  const addr = (m[1] as string).toLowerCase();
  const bits = Number(m[2]);
  if (addr.includes(":")) {
    const value = parseIpv6(addr);
    if (value === undefined || bits > 128) throw badSource(source);
    const all = (1n << 128n) - 1n;
    const mask = all ^ ((1n << BigInt(128 - bits)) - 1n);
    return `${formatIpv6(value & mask)}/${bits}`;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(addr);
  const octets = v4?.slice(1, 5).map(Number);
  if (octets === undefined || octets.some((o) => o > 255) || bits > 32) {
    throw badSource(source);
  }
  const ip = octets.reduce((acc, part) => (acc << 8) | part, 0) >>> 0;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  const net = (ip & mask) >>> 0;
  return `${[24, 16, 8, 0].map((s) => (net >>> s) & 255).join(".")}/${bits}`;
}

/** A declared rule as atoms. */
function atomsOf(rule: FirewallRule): Atom[] {
  return rule.sources.map((source) => {
    const cidr = canonicalCidr(source);
    const v6 = cidr.includes(":");
    if (rule.protocol === "icmp") {
      // Every ICMP type and code; ICMPv6 for an IPv6 range.
      return { protocol: v6 ? "58" : "icmp", from: -1, to: -1, cidr, v6 };
    }
    const [from, to] = portRange(rule.ports);
    return { protocol: rule.protocol, from, to, cidr, v6 };
  });
}

function portRange(ports: string | undefined): [number, number] {
  if (ports === undefined) return [0, 65535];
  const m = /^(\d+)(?:-(\d+))?$/.exec(ports.trim());
  if (!m) {
    throw new FleetError(
      "VALIDATION",
      `a port is a number or a range ("22", "8000-8100"), not "${ports}"`,
    );
  }
  const from = Number(m[1]);
  const to = m[2] === undefined ? from : Number(m[2]);
  if (from > 65535 || to > 65535 || from > to) {
    throw new FleetError(
      "VALIDATION",
      `a port range is within 0-65535 and runs low to high, not "${ports}"`,
    );
  }
  return [from, to];
}

/**
 * The CIDR atoms of a group's `ipPermissions` or `ipPermissionsEgress`;
 * permissions naming groups or prefix lists are not ours and are skipped.
 */
function storedAtoms(group: string, set: string): Atom[] {
  return xmlItems(group, set).flatMap((perm) => {
    const raw = xmlChildText(perm, "ipProtocol") ?? "-1";
    const protocol = raw === "icmpv6" ? "58" : raw;
    const fromText = xmlChildText(perm, "fromPort");
    const toText = xmlChildText(perm, "toPort");
    const ports =
      protocol === "-1"
        ? {}
        : {
            ...(fromText !== undefined ? { from: Number(fromText) } : {}),
            ...(toText !== undefined ? { to: Number(toText) } : {}),
          };
    const v4 = xmlItems(perm, "ipRanges").map((r) => ({
      cidr: xmlChildText(r, "cidrIp") ?? "",
      v6: false,
    }));
    const v6 = xmlItems(perm, "ipv6Ranges").map((r) => ({
      cidr: (xmlChildText(r, "cidrIpv6") ?? "").toLowerCase(),
      v6: true,
    }));
    return [...v4, ...v6]
      .filter((r) => r.cidr !== "")
      .map((r) => ({ protocol, ...ports, ...r }));
  });
}

/** `IpPermissions.N.*`, one permission per atom. */
function permissionParams(atoms: readonly Atom[]): Params {
  return atoms.flatMap((a, i) => {
    const p = `IpPermissions.${i + 1}`;
    const out: Params = [[`${p}.IpProtocol`, a.protocol]];
    if (a.from !== undefined) out.push([`${p}.FromPort`, String(a.from)]);
    if (a.to !== undefined) out.push([`${p}.ToPort`, String(a.to)]);
    out.push(
      a.v6
        ? [`${p}.Ipv6Ranges.1.CidrIpv6`, a.cidr]
        : [`${p}.IpRanges.1.CidrIp`, a.cidr],
    );
    return out;
  });
}

/** The atoms in `want` missing from `have`. */
function missing(want: readonly Atom[], have: readonly Atom[]): Atom[] {
  const present = new Set(have.map(keyOf));
  const seen = new Set<string>();
  return want.filter((a) => {
    const k = keyOf(a);
    if (present.has(k) || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

async function describeGroups(
  ctx: AdapterContext,
  region: string,
  params: Params,
): Promise<{ items: string[]; cursor?: string }> {
  const doc = await ec2(ctx, region, "DescribeSecurityGroups", params);
  const cursor = xmlChildText(doc, "nextToken");
  return {
    items: xmlItems(doc, "securityGroupInfo"),
    ...(cursor ? { cursor } : {}),
  };
}

async function groupItem(
  ctx: AdapterContext,
  region: string,
  id: string,
): Promise<string | undefined> {
  try {
    const { items } = await describeGroups(
      ctx,
      region,
      listParams("GroupId", [id]),
    );
    return items[0];
  } catch (e) {
    if (isNotFound(e)) return undefined;
    throw e;
  }
}

/** A security group. EC2 gives it no creation time. */
function parseGroup(item: string, location: string): ProviderFirewall {
  const { labels, carrier } = labelled(item);
  return {
    providerId: xmlChildText(item, "groupId") ?? "",
    name: xmlChildText(item, "groupName") ?? "",
    location,
    carrier,
    labels,
  };
}

/**
 * Makes a group's CIDR rules equal the declared ones: authorises what is
 * missing first, then revokes what is stale, so no window opens with
 * neither. Inbound always; outbound only when declared (absent leaves the
 * group's egress, by default allow-all, alone). Rules that name another
 * group or a prefix list are left as they are.
 */
async function applyRules(
  ctx: AdapterContext,
  region: string,
  id: string,
  rules: FirewallRules,
): Promise<void> {
  // Every source and port is checked before any request.
  const sides: [string, string, Atom[], boolean][] = [
    ["ipPermissions", "Ingress", rules.inbound.flatMap(atomsOf), true],
  ];
  if (rules.outbound !== undefined) {
    // Exactly these (`[]`: none, so all outbound is denied).
    sides.push([
      "ipPermissionsEgress",
      "Egress",
      rules.outbound.flatMap(atomsOf),
      true,
    ]);
  } else {
    // Omitted: the default, all outbound allowed. A fresh group has it; a
    // group whose egress was narrowed gets it back. Nothing is revoked.
    sides.push(["ipPermissionsEgress", "Egress", [ALLOW_ALL_OUT], false]);
  }
  const item = await groupItem(ctx, region, id);
  if (item === undefined) {
    throw new FleetError("NOT_FOUND", "the security group does not exist");
  }
  for (const [set, side, want, exact] of sides) {
    const have = storedAtoms(item, set);
    const add = missing(want, have);
    const stale = exact ? missing(have, want) : [];
    if (add.length > 0) {
      await ec2(ctx, region, `AuthorizeSecurityGroup${side}`, [
        ["GroupId", id],
        ...permissionParams(add),
      ]);
    }
    if (stale.length > 0) {
      await ec2(ctx, region, `RevokeSecurityGroup${side}`, [
        ["GroupId", id],
        ...permissionParams(stale),
      ]);
    }
  }
}

/** The instance's current security group ids (its primary interface's). */
async function instanceGroups(
  ctx: AdapterContext,
  region: string,
  serverId: string,
): Promise<string[]> {
  const item = await describeInstance(ctx, region, serverId);
  if (item === undefined) {
    throw new FleetError("NOT_FOUND", "the server does not exist");
  }
  return xmlItems(item, "groupSet")
    .map((g) => xmlChildText(g, "groupId") ?? "")
    .filter((g) => g !== "");
}

async function setInstanceGroups(
  ctx: AdapterContext,
  region: string,
  serverId: string,
  groups: string[],
): Promise<void> {
  if (groups.length === 0) {
    throw new FleetError(
      "VALIDATION",
      "an EC2 instance keeps at least one security group; attach another before detaching this one",
    );
  }
  // GroupId.N replaces the instance's whole set.
  await ec2(ctx, region, "ModifyInstanceAttribute", [
    ["InstanceId", serverId],
    ...listParams("GroupId", groups),
  ]);
}

/** A failure that may only mean "not visible yet" or "try again". */
function eventuallyConsistent(e: unknown): boolean {
  if (e instanceof FleetError) return e.data.code === "NOT_FOUND";
  if (!isProviderCallError(e)) return false;
  const cls = classify(e);
  return cls === "notFound" || cls === "transient" || cls === "rateLimited";
}

export const firewalls: NonNullable<FleetAdapter["firewalls"]> = {
  /**
   * CreateSecurityGroup in the region's default VPC (no `VpcId`), tagged at
   * create, named `<name>-cf-<fleet>-<token>` (group names are unique per
   * VPC, so two rows never collide), then its rules. CreateSecurityGroup
   * takes no client token: an ambiguous outcome is resolved by findByToken.
   * If the rules step fails after the group was made, the group exists
   * without (all) its rules; `update` puts them right.
   */
  async create(ctx, i) {
    const region = regionOf(i.location, "firewalls");
    const tags = namedCarrierTags(i.name, i.fleetId, i.token);
    const groupName = nameWithCarrier(i.name, i.fleetId, i.token);
    const rules: FirewallRules = {
      inbound: i.inbound,
      ...(i.outbound ? { outbound: i.outbound } : {}),
    };
    // Refused before any request: a bad source or port, and a group name
    // EC2 refuses (it may not start with "sg-").
    [...rules.inbound, ...(rules.outbound ?? [])].forEach(atomsOf);
    if (i.name.toLowerCase().startsWith("sg-")) {
      throw new FleetError(
        "VALIDATION",
        'an AWS security group name may not start with "sg-"',
      );
    }
    const doc = await ec2(ctx, region, "CreateSecurityGroup", [
      ["GroupName", groupName],
      ["GroupDescription", `convex-fleet ${i.name}`],
      ...tagSpecParams(1, "security-group", tags),
    ]);
    const providerId = createdId(doc, "groupId", "CreateSecurityGroup");
    try {
      await applyRules(ctx, region, providerId, rules);
    } catch (e) {
      // The group exists. Where the rule calls failed only because a new
      // group's id is not yet visible, or on a throttle or no reply, report
      // an ambiguous outcome, so the row reconciles by token and `update`
      // applies the rules. Anything else (a rule EC2 refuses, a limit)
      // stands as it is: the row fails visibly and the sweep removes the
      // tagged group.
      if (!eventuallyConsistent(e)) throw e;
      const why = isProviderCallError(e) ? e.message : String(e);
      throw new ProviderCallError({
        status: 0,
        message: `the security group was created but its rules were not applied: ${why}`,
      });
    }
    return {
      providerId,
      name: groupName,
      location: region,
      carrier: { fleetId: i.fleetId, token: i.token },
      labels: tags,
    };
  },

  async update(ctx, id, rules, location) {
    await applyRules(ctx, regionOf(location, "firewalls"), id, rules);
  },

  async attach(ctx, id, serverId, location) {
    const region = regionOf(location, "firewalls");
    const groups = await instanceGroups(ctx, region, serverId);
    if (groups.includes(id)) return;
    await setInstanceGroups(ctx, region, serverId, [...groups, id]);
  },

  async detach(ctx, id, serverId, location) {
    const region = regionOf(location, "firewalls");
    const groups = await instanceGroups(ctx, region, serverId);
    if (!groups.includes(id)) return;
    await setInstanceGroups(
      ctx,
      region,
      serverId,
      groups.filter((g) => g !== id),
    );
  },

  async get(ctx, id, location) {
    const region = regionOf(location, "firewalls");
    const item = await groupItem(ctx, region, id);
    return item === undefined ? null : parseGroup(item, region);
  },

  async list(ctx, f) {
    const region = regionOf(f.location, "firewalls");
    const page = await describeGroups(ctx, region, [
      ["MaxResults", String(PAGE_SIZE)],
      ...(f.cursor ? ([["NextToken", f.cursor]] as Params) : []),
    ]);
    return {
      items: page.items.map((i) => parseGroup(i, region)),
      ...(page.cursor ? { cursor: page.cursor } : {}),
    };
  },

  async findByToken(ctx, token, location) {
    const region = regionOf(location, "firewalls");
    const { items } = await describeGroups(
      ctx,
      region,
      filterParams([tokenFilter(token)]),
    );
    return withToken(
      items.map((i) => parseGroup(i, region)),
      token,
    );
  },

  async delete(ctx, id, location) {
    const region = regionOf(location, "firewalls");
    // DependencyViolation (still attached somewhere) is busy: retried.
    await ec2(ctx, region, "DeleteSecurityGroup", [["GroupId", id]]);
  },

  async setCarrier(ctx, id, fleetId, token, location) {
    await createCarrierTags(
      ctx,
      regionOf(location, "firewalls"),
      id,
      fleetId,
      token,
    );
  },
};
