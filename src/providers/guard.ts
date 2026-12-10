import { isProviderCallError } from "../shared/classify.js";
import { assertFleetId } from "../shared/tokens.js";
import { FleetError, type ResourceKind } from "../shared/types.js";
import type { AdapterContext, Carrier, FleetAdapter } from "./types.js";

/** The adapter group serving each kind; also the capability's name. */
export const KIND_GROUP = {
  server: "servers",
  reservedIp: "reservedIps",
  firewall: "firewalls",
  sshKey: "sshKeys",
  image: "images",
} as const satisfies Record<ResourceKind, string>;

/** What `get` and `findByToken` return, for every kind. */
export type Found = { providerId: string; carrier: Carrier | null };

/** What every kind's group can do, whatever the kind. */
export type KindOps = {
  get(
    ctx: AdapterContext,
    id: string,
    location?: string,
  ): Promise<Found | null>;
  findByToken(
    ctx: AdapterContext,
    token: string,
    location?: string,
  ): Promise<Found | null>;
  delete(ctx: AdapterContext, id: string, location?: string): Promise<void>;
};

/**
 * The adapter's group for `kind`; throws `CAPABILITY`, naming the group
 * (`"reservedIps"`, say), when the adapter has none.
 */
export function kindOps(adapter: FleetAdapter, kind: ResourceKind): KindOps {
  const name = KIND_GROUP[kind];
  const group = adapter[name];
  if (group === undefined) {
    throw new FleetError(
      "CAPABILITY",
      `this provider's adapter has no ${name}`,
      name,
    );
  }
  return group;
}

/**
 * Throws `FOREIGN` (naming only the kind, and that it was not `done`) unless
 * a resource read from the provider is provably this fleet's: where the kind
 * carries the fleet id, its carrier must name `fleetId`; where it carries
 * nothing (`none`), the row's stored `rowFleetId` must equal `fleetId`.
 */
export function assertOwned(
  adapter: FleetAdapter,
  kind: ResourceKind,
  found: Found,
  a: { fleetId: string; rowFleetId?: string },
  done: string,
): void {
  if (adapter.capabilities.carriers[kind] === "none") {
    if (a.rowFleetId !== a.fleetId) {
      throw new FleetError(
        "FOREIGN",
        `this ${kind} carries no fleet id and its row is not this fleet's; not ${done}`,
      );
    }
  } else if (found.carrier?.fleetId !== a.fleetId) {
    throw new FleetError(
      "FOREIGN",
      `this ${kind} does not carry this fleet's id; not ${done}`,
    );
  }
}

/**
 * Deletes a provider resource only if it is provably this fleet's. It reads
 * the resource first: gone is `"missing"`. Where the kind carries the fleet
 * id, the carrier must name `fleetId`; where it carries nothing (`none`),
 * the row's stored `rowFleetId` must equal `fleetId`. Anything else throws
 * `FOREIGN` (naming only the kind) and deletes nothing. A delete the
 * provider answers with not-found is `"missing"` too; any other provider
 * error is thrown for the caller to classify.
 */
export async function deleteOwned(
  adapter: FleetAdapter,
  kind: ResourceKind,
  ctx: AdapterContext,
  a: { id: string; location?: string; fleetId: string; rowFleetId?: string },
): Promise<"deleted" | "missing"> {
  assertFleetId(a.fleetId);
  const ops = kindOps(adapter, kind);
  const found = await ops.get(ctx, a.id, a.location);
  if (found === null) return "missing";
  assertOwned(adapter, kind, found, a, "deleted");
  try {
    await ops.delete(ctx, a.id, a.location);
  } catch (e) {
    if (isProviderCallError(e) && adapter.classify(e) === "notFound") {
      return "missing";
    }
    throw e;
  }
  return "deleted";
}
