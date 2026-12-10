import {
  isProviderCallError,
  ProviderCallError,
} from "../../shared/classify.js";
import { xmlChild, xmlChildText, xmlItems } from "../../shared/xml.js";
import type {
  AdapterContext,
  FleetAdapter,
  ProviderReservedIp,
} from "../types.js";
import { isNotFound } from "./errors.js";
import {
  ec2,
  filterParams,
  listParams,
  type Params,
  regionOf,
  tagSpecParams,
} from "./query.js";
import { describeInstance } from "./servers.js";
import {
  createdId,
  createdLabels,
  labelled,
  namedCarrierTags,
  tokenFilter,
  withToken,
} from "./tags.js";

/**
 * How `attach` waits for the instance to leave `pending`: at most
 * `attempts` DescribeInstances calls, `delayMs` apart (about a minute).
 * Bounded by count, not by a clock (the adapter reads none). Still pending
 * after the last is a `busy` error (`IncorrectInstanceState`, the code EC2
 * gives AssociateAddress on a pending instance), so the caller's retry
 * policy does the longer waiting. Mutable only so tests can set the delay
 * to 0.
 */
export const ATTACH_POLL = { attempts: 12, delayMs: 5000 };

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** One `addressesSet` item as a reserved IP. EC2 gives no allocation time. */
function parseAddress(item: string, location: string): ProviderReservedIp {
  const { labels, carrier } = labelled(item);
  const serverId = xmlChildText(item, "instanceId");
  return {
    providerId: xmlChildText(item, "allocationId") ?? "",
    ip: xmlChildText(item, "publicIp") ?? "",
    location,
    ...(serverId ? { serverId } : {}),
    carrier,
    labels,
  };
}

/** DescribeAddresses (never paginated), as items. */
async function describeAddresses(
  ctx: AdapterContext,
  region: string,
  params: Params,
): Promise<string[]> {
  const doc = await ec2(ctx, region, "DescribeAddresses", params);
  return xmlItems(doc, "addressesSet");
}

async function addressItem(
  ctx: AdapterContext,
  region: string,
  id: string,
): Promise<string | undefined> {
  try {
    const [item] = await describeAddresses(
      ctx,
      region,
      listParams("AllocationId", [id]),
    );
    return item;
  } catch (e) {
    if (isNotFound(e)) return undefined;
    throw e;
  }
}

/** Instance states whose Elastic IP association is on its way out. */
const RELEASING = new Set(["shutting-down", "terminated"]);

/**
 * What an `AssociateAddress` refusal means, read from the address:
 * - `attached`: `Resource.AlreadyAssociated` with the address already
 *   listing the instance asked for. An earlier attach whose reply was
 *   lost took effect, so the attach is done.
 * - `releasing`: `Resource.AlreadyAssociated` with the address listing no
 *   instance yet, or still held by another instance that is shutting
 *   down, terminated or gone. The old association is released about 25 s
 *   after a terminate (recorded live, Task 19), so the attach is worth
 *   retrying. One listing a network interface but no instance is retried
 *   too: what the release window lists besides "no instance" was not
 *   recorded, so it can't be told apart from an interface holder. The
 *   busy error carries EC2's refusal, so that is the failure recorded
 *   once the retries run out.
 * - `refused`: anything else, including an address DescribeAddresses
 *   doesn't list (no release in progress). The refusal stands.
 */
async function refusalState(
  ctx: AdapterContext,
  region: string,
  id: string,
  serverId: string,
  e: unknown,
): Promise<"attached" | "releasing" | "refused"> {
  if (!(isProviderCallError(e) && e.code === "Resource.AlreadyAssociated")) {
    return "refused";
  }
  const item = await addressItem(ctx, region, id);
  if (item === undefined) return "refused";
  const holder = xmlChildText(item, "instanceId");
  // Listing no holder while AssociateAddress still refuses it: the old
  // association is being released (re-verified live, Task 19).
  if (!holder) return "releasing";
  if (holder === serverId) return "attached";
  const held = await describeInstance(ctx, region, holder);
  const state =
    held === undefined
      ? "terminated"
      : (xmlChildText(xmlChild(held, "instanceState") ?? "", "name") ?? "");
  return RELEASING.has(state) ? "releasing" : "refused";
}

export const reservedIps: NonNullable<FleetAdapter["reservedIps"]> = {
  async create(ctx, i) {
    const region = regionOf(i.location, "reserved IPs");
    const tags = namedCarrierTags(i.name, i.fleetId, i.token);
    // AllocateAddress takes no client token: an ambiguous outcome is
    // resolved by findByToken (the tags are set atomically with the create).
    const doc = await ec2(ctx, region, "AllocateAddress", [
      ["Domain", "vpc"],
      ...tagSpecParams(1, "elastic-ip", tags),
    ]);
    return {
      providerId: createdId(doc, "allocationId", "AllocateAddress"),
      ip: xmlChildText(doc, "publicIp") ?? "",
      location: region,
      ...createdLabels(doc, tags),
    };
  },

  async get(ctx, id, location) {
    const region = regionOf(location, "reserved IPs");
    const item = await addressItem(ctx, region, id);
    return item === undefined ? null : parseAddress(item, region);
  },

  async list(ctx, f) {
    const region = regionOf(f.location, "reserved IPs");
    // DescribeAddresses is not paginated: one page, no cursor.
    const items = await describeAddresses(ctx, region, []);
    return { items: items.map((i) => parseAddress(i, region)) };
  },

  async findByToken(ctx, token, location) {
    const region = regionOf(location, "reserved IPs");
    const items = await describeAddresses(
      ctx,
      region,
      filterParams([tokenFilter(token)]),
    );
    return withToken(
      items.map((i) => parseAddress(i, region)),
      token,
    );
  },

  async delete(ctx, id, location) {
    const region = regionOf(location, "reserved IPs");
    // In the default VPC, releasing also disassociates.
    await ec2(ctx, region, "ReleaseAddress", [["AllocationId", id]]);
  },

  async attach(ctx, id, serverId, location) {
    const region = regionOf(location, "reserved IPs");
    for (let attempt = 1; ; attempt++) {
      // Not found yet is "still pending" too: a new instance's id takes a
      // moment to be visible (eventual consistency).
      const item = await describeInstance(ctx, region, serverId);
      const state =
        item === undefined
          ? "pending"
          : (xmlChildText(xmlChild(item, "instanceState") ?? "", "name") ??
            "pending");
      if (state !== "pending") break;
      if (attempt >= ATTACH_POLL.attempts) {
        throw new ProviderCallError({
          status: 400,
          code: "IncorrectInstanceState",
          message: `the instance was still pending after ${attempt} checks; the reserved IP is not attached yet`,
        });
      }
      await sleep(ATTACH_POLL.delayMs);
    }
    try {
      await ec2(ctx, region, "AssociateAddress", [
        ["AllocationId", id],
        ["InstanceId", serverId],
        // An address attached elsewhere is an error the caller sees, never
        // silently moved (EC2's default in a VPC).
        ["AllowReassociation", "false"],
      ]);
    } catch (e) {
      const state = await refusalState(ctx, region, id, serverId, e);
      if (state === "attached") return;
      if (state === "releasing") {
        const refusal = e as ProviderCallError;
        throw new ProviderCallError({
          status: 409,
          code: "AddressStillReleasing",
          message: `${refusal.code}: ${refusal.message} (the Elastic IP is still associated, but with no running instance; the attach is retried)`,
        });
      }
      throw e;
    }
  },

  async detach(ctx, id, location) {
    const region = regionOf(location, "reserved IPs");
    const item = await addressItem(ctx, region, id);
    const associationId =
      item === undefined ? undefined : xmlChildText(item, "associationId");
    if (!associationId) return;
    await ec2(ctx, region, "DisassociateAddress", [
      ["AssociationId", associationId],
    ]);
  },
};
