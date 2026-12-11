import {
  isProviderCallError,
  ProviderCallError,
} from "../../shared/classify.js";
import {
  carrierToken,
  nameWithCarrier,
  parseCarrier,
  stripCarrier,
} from "../../shared/tokens.js";
import { type FirewallRule, FleetError } from "../../shared/types.js";
import type {
  AdapterContext,
  Carrier,
  CreateFirewallInput,
  FirewallRules,
  FleetAdapter,
  Page,
  ProviderFirewall,
} from "../types.js";
import { classify } from "./errors.js";
import {
  allPages,
  compute,
  gcpName,
  listPage,
  networkOf,
  orNull,
  timeOf,
} from "./http.js";
import { parseServerId } from "./ids.js";
import {
  type Operation,
  settle,
  type WaitBudget,
  waitBudget,
} from "./operations.js";

const isAmbiguous = (e: Parameters<typeof classify>[0]) => {
  const cls = classify(e);
  return cls === "transient" || cls === "unknown";
};

/**
 * A declared firewall is a group of VPC firewall rules (plan Contract 7):
 * every rule targets the group's selector network tag
 * (`convex-fleet-fw-<row token>`, the group's `providerId`), is named
 * `<selector>-<part>`, and ends its description in the carrier (rules have
 * no labels), and is made on the account's network (`gcp.network`, else
 * `default`; `update` never moves a rule between networks). Ingress: one
 * allow per declared rule and address family at priority 1000, and a
 * deny-all at 65000, which overrides the `default` network's 65534
 * allows. Egress: rules and a deny-all likewise; `[]` the deny-all only;
 * omitted, an explicit allow-all at 1000, so two firewalls on one server
 * keep the union of what they allow. Every other rule is reported alone
 * and never deleted: `delete` refuses an id that isn't a selector.
 */

/** The selector tag's prefix; a group's rules are named after it. */
export const SELECTOR_PREFIX = "convex-fleet-fw-";
const SELECTOR = /^convex-fleet-fw-[a-z0-9]{16}$/;
const MEMBER = /^(convex-fleet-fw-[a-z0-9]{16})-[a-z0-9]+$/;

export const ALLOW_PRIORITY = 1000;
export const DENY_PRIORITY = 65_000;

/** Pages of firewall rules read: a project's rule quota is a few hundred. */
const LIST_CAP = 10;

/** The selector tag (and group id) for a row token. */
export function selectorFor(token: string): string {
  carrierToken("a", token);
  return `${SELECTOR_PREFIX}${token}`;
}

type Family = 4 | 6;
type Direction = "INGRESS" | "EGRESS";
type Protocol = { IPProtocol: string; ports?: string[] };

export type RawRule = {
  name: string;
  network?: string;
  direction?: Direction;
  priority?: number;
  targetTags?: string[];
  sourceRanges?: string[];
  destinationRanges?: string[];
  allowed?: Protocol[];
  denied?: Protocol[];
  description?: string;
  disabled?: boolean;
  creationTimestamp?: string;
};

const familyOf = (cidr: string): Family => (cidr.includes(":") ? 6 : 4);

/** A declared rule's protocol as GCP names it: ICMPv6 is protocol 58 (UNVERIFIED). */
function protocolOf(r: FirewallRule, family: Family): Protocol {
  const IPProtocol =
    r.protocol === "icmp" ? (family === 6 ? "58" : "icmp") : r.protocol;
  return r.ports === undefined || r.protocol === "icmp"
    ? { IPProtocol }
    : { IPProtocol, ports: [r.ports] };
}

/**
 * The rules a declaration becomes, by name: the group's desired state, on
 * `network` (a network's name; the `default` network unless given).
 */
export function rulesFor(
  selector: string,
  description: string,
  rules: FirewallRules,
  network = "default",
): RawRule[] {
  const out: RawRule[] = [];
  const base = (
    part: string,
    direction: Direction,
    priority: number,
    ranges: string[],
  ): RawRule => ({
    name: gcpName(`${selector}-${part}`),
    network: `global/networks/${gcpName(network)}`,
    direction,
    priority,
    targetTags: [selector],
    ...(direction === "INGRESS"
      ? { sourceRanges: ranges }
      : { destinationRanges: ranges }),
    description,
  });
  const each = (list: FirewallRule[], direction: Direction, tag: string) => {
    list.forEach((r, n) => {
      for (const family of [4, 6] as const) {
        const ranges = r.sources.filter((s) => familyOf(s) === family);
        if (ranges.length === 0) continue;
        out.push({
          ...base(`${tag}${n}v${family}`, direction, ALLOW_PRIORITY, ranges),
          allowed: [protocolOf(r, family)],
        });
      }
    });
  };
  const all = (direction: Direction, tag: string, allow: boolean) => {
    for (const [family, range] of [
      [4, "0.0.0.0/0"],
      [6, "::/0"],
    ] as const) {
      const rule = base(
        `${tag}v${family}`,
        direction,
        allow ? ALLOW_PRIORITY : DENY_PRIORITY,
        [range],
      );
      out.push(
        allow
          ? { ...rule, allowed: [{ IPProtocol: "all" }] }
          : { ...rule, denied: [{ IPProtocol: "all" }] },
      );
    }
  };
  // Deny-alls first: a group cut short (a create or an update that
  // stopped partway) then fails closed, never open to the `default`
  // network's 65534 allows.
  all("INGRESS", "indeny", false);
  if (rules.outbound !== undefined) all("EGRESS", "outdeny", false);
  each(rules.inbound, "INGRESS", "in");
  if (rules.outbound === undefined) {
    all("EGRESS", "outall", true);
  } else {
    each(rules.outbound, "EGRESS", "out");
  }
  return out;
}

/** Whether a rule is one of a group's deny-alls, made before its allows. */
const isDeny = (r: RawRule) => r.denied !== undefined;

/** Every firewall rule in the project (a bounded read, refused when cut). */
async function allRules(ctx: AdapterContext): Promise<RawRule[]> {
  return await allPages(
    ctx,
    LIST_CAP,
    (cursor) => listPage<RawRule>(ctx, "global/firewalls", cursor),
    { complete: "GET global/firewalls" },
  );
}

/** A group's rules, by the selector their names start with. */
function membersOf(rules: RawRule[], selector: string): RawRule[] {
  return rules.filter((r) => MEMBER.exec(r.name)?.[1] === selector);
}

/** The selector's row token. */
const tokenOfSelector = (selector: string) =>
  selector.slice(SELECTOR_PREFIX.length);

/** A group's rules that carry its own carrier (the token its selector names). */
function ownMembersOf(rules: RawRule[], selector: string): RawRule[] {
  const token = tokenOfSelector(selector);
  return membersOf(rules, selector).filter(
    (r) => parseCarrier(r.description ?? "")?.token === token,
  );
}

/**
 * A group as the register sees it: the carrier only when every rule ends
 * its description in the same one, the name the description's app part.
 */
function toFirewall(selector: string, rules: RawRule[]): ProviderFirewall {
  const carriers = rules.map((r) => parseCarrier(r.description ?? ""));
  const first = carriers[0] ?? null;
  const agree =
    first !== null &&
    carriers.every(
      (c) => c?.fleetId === first.fleetId && c?.token === first.token,
    );
  // The carrier is the group's only if it names the selector's own token.
  const carrier: Carrier | null =
    agree && first.token === tokenOfSelector(selector) ? first : null;
  const fw: ProviderFirewall = {
    providerId: selector,
    name: stripCarrier(rules[0]?.description ?? selector) || selector,
    carrier,
  };
  const times = rules
    .map((r) => timeOf(r.creationTimestamp))
    .filter((t): t is number => t !== undefined);
  if (times.length > 0) fw.createdAt = Math.min(...times);
  return fw;
}

/** A rule that is no group's: listed alone, by its name, never ours. */
function foreignRule(r: RawRule): ProviderFirewall {
  const fw: ProviderFirewall = {
    providerId: r.name,
    name: r.name,
    carrier: parseCarrier(r.description ?? ""),
  };
  const t = timeOf(r.creationTimestamp);
  if (t !== undefined) fw.createdAt = t;
  return fw;
}

/** Every group and every other rule, as listed firewalls. */
function grouped(rules: RawRule[]): ProviderFirewall[] {
  const groups = new Map<string, RawRule[]>();
  const out: ProviderFirewall[] = [];
  for (const r of rules) {
    const selector = MEMBER.exec(r.name)?.[1];
    if (selector === undefined) {
      out.push(foreignRule(r));
      continue;
    }
    const list = groups.get(selector) ?? [];
    list.push(r);
    groups.set(selector, list);
  }
  for (const [selector, list] of groups)
    out.unshift(toFirewall(selector, list));
  return out;
}

/** A group id: its selector tag, or `VALIDATION`. */
function selectorOf(id: string): string {
  if (!SELECTOR.test(id)) {
    throw new FleetError(
      "VALIDATION",
      `${JSON.stringify(id.slice(0, 64))} is not a GCP firewall group id (${SELECTOR_PREFIX}<token>)`,
    );
  }
  return id;
}

async function insertRule(
  ctx: AdapterContext,
  rule: RawRule,
  budget: WaitBudget,
): Promise<void> {
  const op = await compute<Operation>(ctx, "POST", "global/firewalls", {
    body: rule,
  });
  await settle(ctx, op, [], budget);
}

async function deleteRule(ctx: AdapterContext, name: string): Promise<void> {
  await compute(ctx, "DELETE", `global/firewalls/${gcpName(name)}`);
}

/** Inserts rules at once, then waits on each: one rule's wait no longer holds up the next. */
async function insertAll(
  ctx: AdapterContext,
  rules: RawRule[],
  made: string[],
  budget: WaitBudget,
): Promise<void> {
  const ops: Operation[] = [];
  let failure: unknown;
  for (const rule of rules) {
    try {
      ops.push(
        await compute<Operation>(ctx, "POST", "global/firewalls", {
          body: rule,
        }),
      );
      made.push(rule.name);
    } catch (e) {
      failure = e;
      break;
    }
  }
  // Every accepted insert is waited on, even after a failure, so a
  // rollback never races a rule still being made.
  for (const op of ops) {
    try {
      await settle(ctx, op, [], budget);
    } catch (e) {
      failure ??= e;
    }
  }
  if (failure !== undefined) throw failure;
}

/** A group's rules in the order they come off: allows first, deny-alls last (fails closed). */
const allowsFirst = (rules: RawRule[]) => [
  ...rules.filter((r) => !isDeny(r)),
  ...rules.filter(isDeny),
];

/** Deletes a rule, taking one already gone (or never made) as done. */
async function deleteIfThere(ctx: AdapterContext, name: string): Promise<void> {
  try {
    await deleteRule(ctx, name);
  } catch (e) {
    if (!isProviderCallError(e) || e.status !== 404) throw e;
  }
}

/** The fields a PATCH sends: the ones a rule's update may change. */
function mutable(r: RawRule): Partial<RawRule> {
  return {
    priority: r.priority,
    targetTags: r.targetTags,
    ...(r.sourceRanges ? { sourceRanges: r.sourceRanges } : {}),
    ...(r.destinationRanges ? { destinationRanges: r.destinationRanges } : {}),
    ...(r.allowed ? { allowed: r.allowed } : {}),
    ...(r.denied ? { denied: r.denied } : {}),
    description: r.description,
    disabled: false,
  };
}

/** The fields `update` compares, so a rule that already matches isn't patched. */
function shape(r: RawRule): string {
  return JSON.stringify([
    r.disabled === true,
    r.direction,
    r.priority,
    r.targetTags ?? [],
    r.sourceRanges ?? [],
    r.destinationRanges ?? [],
    r.allowed ?? [],
    r.denied ?? [],
    r.description ?? "",
  ]);
}

/** `instances.setTags` with the tags' fingerprint, retried once on a stale one. */
async function retag(
  ctx: AdapterContext,
  serverId: string,
  change: (tags: string[]) => string[],
): Promise<void> {
  const { zone, name } = parseServerId(serverId);
  const path = `zones/${zone}/instances/${name}`;
  for (let attempt = 0; ; attempt++) {
    const raw = await compute<{
      tags?: { items?: string[] | null; fingerprint?: string } | null;
    }>(ctx, "GET", path);
    const items = raw.tags?.items ?? [];
    const next = change(items);
    if (next.length === items.length && next.every((t) => items.includes(t))) {
      return;
    }
    try {
      await compute(ctx, "POST", `${path}/setTags`, {
        body: { items: next, fingerprint: raw.tags?.fingerprint },
      });
      return;
    } catch (e) {
      const stale =
        isProviderCallError(e) &&
        (e.status === 412 || e.code === "conditionNotMet");
      if (!stale || attempt >= 1) throw e;
    }
  }
}

export const firewalls: NonNullable<FleetAdapter["firewalls"]> = {
  /**
   * Inserts the group's deny-alls, then its allows, all waited on within
   * this call's one budget. A refusal deletes what was made (allows first)
   * and throws it. An ambiguous failure, or a clean-up that fails too,
   * leaves the create ambiguous (transient): reconciliation finds the
   * partial group by its token and registers it as the row's firewall,
   * the component marks its declaration stale, and the next `update`
   * completes the group (deny-alls first, so it fails closed meanwhile).
   */
  async create(ctx: AdapterContext, i: CreateFirewallInput) {
    const selector = selectorFor(i.token);
    const description = nameWithCarrier(i.name, i.fleetId, i.token);
    const rules = rulesFor(selector, description, i, networkOf(ctx));
    const made: string[] = [];
    const budget = waitBudget();
    try {
      // The deny-alls, waited on, before any allow.
      await insertAll(ctx, rules.filter(isDeny), made, budget);
      await insertAll(
        ctx,
        rules.filter((r) => !isDeny(r)),
        made,
        budget,
      );
    } catch (e) {
      // An outcome that may yet happen (a wait that ran out) can't be
      // rolled back: the create is left ambiguous, reconciled by token.
      if (!isProviderCallError(e) || isAmbiguous(e)) throw e;
      // Allows off before deny-alls, so a rollback cut short fails closed.
      const byName = new Map(rules.map((r) => [r.name, r]));
      const undo = allowsFirst(
        made
          .map((n) => byName.get(n))
          .filter((r): r is RawRule => r !== undefined)
          .reverse(),
      );
      try {
        for (const rule of undo) await deleteIfThere(ctx, rule.name);
      } catch {
        throw new ProviderCallError({
          status: 0,
          message: `creating firewall rules failed and so did removing the ${made.length} made: ${
            e instanceof Error ? e.message : String(e)
          }`,
        });
      }
      throw e;
    }
    return {
      providerId: selector,
      name: i.name,
      carrier: { fleetId: i.fleetId, token: i.token },
    };
  },

  /**
   * Syncs the group to the declaration rule by rule: patches a rule that
   * differs, inserts a missing one, deletes one no longer declared.
   */
  async update(ctx: AdapterContext, id: string, rules: FirewallRules) {
    const selector = selectorOf(id);
    const have = ownMembersOf(await allRules(ctx), selector);
    const description = have[0]?.description;
    if (description === undefined) {
      throw new ProviderCallError({
        status: 404,
        code: "notFound",
        message: `firewall group ${selector} has no rules carrying its carrier`,
      });
    }
    // In `rulesFor`'s order: deny-alls before allows, so an update cut
    // short fails closed.
    const want = rulesFor(selector, description, rules, networkOf(ctx));
    const byName = new Map(have.map((r) => [r.name, r]));
    const budget = waitBudget();
    for (const rule of want) {
      const old = byName.get(rule.name);
      if (old === undefined) {
        await insertRule(ctx, rule, budget);
      } else if (shape(old) !== shape(rule)) {
        const op = await compute<Operation>(
          ctx,
          "PATCH",
          `global/firewalls/${rule.name}`,
          { body: mutable(rule) },
        );
        await settle(ctx, op, [], budget);
      }
    }
    const wanted = new Set(want.map((r) => r.name));
    for (const old of have) {
      if (!wanted.has(old.name)) await deleteRule(ctx, old.name);
    }
  },

  /** Adds the selector tag to the server (`<zone>/<name>`). */
  async attach(ctx: AdapterContext, id: string, serverId: string) {
    const selector = selectorOf(id);
    await retag(ctx, serverId, (tags) =>
      tags.includes(selector) ? tags : [...tags, selector],
    );
  },

  /** Removes the selector tag from the server. */
  async detach(ctx: AdapterContext, id: string, serverId: string) {
    const selector = selectorOf(id);
    await retag(ctx, serverId, (tags) => tags.filter((t) => t !== selector));
  },

  /** A group by its selector, or a lone rule by its name; `null` if none. */
  async get(ctx: AdapterContext, id: string) {
    if (SELECTOR.test(id)) {
      const members = membersOf(await allRules(ctx), id);
      return members.length === 0 ? null : toFirewall(id, members);
    }
    const rule = await orNull(
      compute<RawRule>(ctx, "GET", `global/firewalls/${gcpName(id)}`),
    );
    return rule === null ? null : foreignRule(rule);
  },

  /**
   * Every group, and every other rule alone (reported, never ours), in one
   * page: a group's rules may span the provider's pages.
   */
  async list(ctx: AdapterContext): Promise<Page<ProviderFirewall>> {
    return { items: grouped(await allRules(ctx)) };
  },

  async findByToken(ctx: AdapterContext, token: string) {
    const selector = selectorFor(token);
    const members = membersOf(await allRules(ctx), selector);
    if (members.length === 0) return null;
    const fw = toFirewall(selector, members);
    return fw.carrier?.token === token ? fw : null;
  },

  /**
   * Deletes every rule of the group carrying its carrier; a rule already
   * gone is skipped, and a group with none left is `notFound`. Any id that
   * isn't a group selector (a lone rule, always someone else's: the fleet
   * only makes groups, and a rule's carrier can be forged in its
   * description) is refused `FOREIGN` before any request.
   */
  async delete(ctx: AdapterContext, id: string) {
    if (!SELECTOR.test(id)) {
      throw new FleetError(
        "FOREIGN",
        "on GCP only a fleet rule group is deleted, never a lone firewall rule",
      );
    }
    const members = ownMembersOf(await allRules(ctx), id);
    if (members.length === 0) {
      throw new ProviderCallError({
        status: 404,
        code: "notFound",
        message: `firewall group ${id} has no rules`,
      });
    }
    for (const rule of allowsFirst(members)) {
      await deleteIfThere(ctx, rule.name);
    }
  },
};
