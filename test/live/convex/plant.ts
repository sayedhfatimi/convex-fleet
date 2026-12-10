import { v } from "convex/values";
import { adapterFor } from "../../../src/providers/registry.js";
import { newRowToken } from "../../../src/shared/tokens.js";
import { internalAction } from "./_generated/server";
import { ACCOUNTS, contextFor, credentialsOf, described } from "./inventory.js";

/**
 * Resources made straight through an adapter, with no row: Step 4's server
 * whose create "lost its reply" (found again by its token), and Step 5's
 * orphan and other-fleet resources for the sweep. Every name starts with
 * `cflt-`; the carrier's fleet id is `livetest` or another test fleet id,
 * never anyone else's. `remove` is the cleanup of last resort: it deletes
 * only a resource whose name starts with `cflt-` and whose carrier names a
 * test fleet.
 */

const TEST_FLEETS = new Set(["livetest", "livetestother"]);
const PREFIX = "cflt-";

const vKind = v.union(
  v.literal("server"),
  v.literal("firewall"),
  v.literal("sshKey"),
);

function checked(account: string, name: string, fleetId: string) {
  const decl = ACCOUNTS[account];
  if (decl === undefined) throw new Error(`unknown account "${account}"`);
  if (!name.startsWith(PREFIX)) throw new Error(`name must start ${PREFIX}`);
  if (!TEST_FLEETS.has(fleetId)) throw new Error(`not a test fleet id`);
  return decl.provider;
}

/** A fresh row token, in the component's format. */
export const token = internalAction({
  args: {},
  handler: async () => newRowToken(),
});

/**
 * Makes one resource carrying `fleetId` and `token` (a fresh one when
 * omitted). A server takes `location`, `serverType` and a base `image`
 * reference, and no boot script. Returns its provider id and token.
 */
export const plant = internalAction({
  args: {
    account: v.string(),
    kind: vKind,
    name: v.string(),
    fleetId: v.string(),
    token: v.optional(v.string()),
    location: v.optional(v.string()),
    serverType: v.optional(v.string()),
    image: v.optional(v.string()),
  },
  handler: async (_ctx, a) => {
    const provider = checked(a.account, a.name, a.fleetId);
    const adapter = adapterFor(provider);
    const credentials = credentialsOf(provider);
    const actx = contextFor(credentials);
    const token = a.token ?? newRowToken();
    try {
      if (a.kind === "server") {
        if (!a.location || !a.serverType || !a.image || !adapter.images) {
          throw new Error("a server needs location, serverType and image");
        }
        const image = await adapter.images.resolveBase(
          actx,
          a.image,
          a.location,
        );
        const s = await adapter.servers.create(actx, {
          name: a.name,
          location: a.location,
          serverType: a.serverType,
          image,
          firewallIds: [],
          sshKeys: { providerIds: [], inline: [] },
          fleetId: a.fleetId,
          token,
        });
        return { providerId: s.providerId, token, state: s.state };
      }
      if (a.kind === "firewall") {
        if (!adapter.firewalls) throw new Error("no firewalls");
        const f = await adapter.firewalls.create(actx, {
          name: a.name,
          ...(a.location === undefined ? {} : { location: a.location }),
          inbound: [
            { protocol: "tcp", ports: "22", sources: ["203.0.113.0/24"] },
          ],
          fleetId: a.fleetId,
          token,
        });
        return { providerId: f.providerId, token };
      }
      if (!adapter.sshKeys) throw new Error("no SSH key objects");
      const k = await adapter.sshKeys.create(actx, {
        name: a.name,
        // A throwaway key; its private half was never kept.
        publicKey:
          "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBM1dU1MV8a/zI3DN+HzygVQRE6fzq6nGHCaktTWqY3O convex-fleet-livetest",
        ...(a.location === undefined ? {} : { location: a.location }),
        fleetId: a.fleetId,
        token,
      });
      return { providerId: k.providerId, token };
    } catch (e) {
      return { error: described(e, credentials) };
    }
  },
});

/**
 * Deletes one planted resource, the cleanup of last resort: read first,
 * and refused unless its name starts with `cflt-` and its carrier names a
 * test fleet.
 */
export const remove = internalAction({
  args: {
    account: v.string(),
    kind: vKind,
    providerId: v.string(),
    location: v.optional(v.string()),
  },
  handler: async (_ctx, a) => {
    const decl = ACCOUNTS[a.account];
    if (decl === undefined) throw new Error(`unknown account "${a.account}"`);
    const adapter = adapterFor(decl.provider);
    const group =
      a.kind === "server"
        ? adapter.servers
        : a.kind === "firewall"
          ? adapter.firewalls
          : adapter.sshKeys;
    if (group === undefined) throw new Error(`no ${a.kind} group`);
    const credentials = credentialsOf(decl.provider);
    const actx = contextFor(credentials);
    try {
      const found = await group.get(actx, a.providerId, a.location);
      if (found === null) return { gone: true };
      if (
        !found.name.startsWith(PREFIX) ||
        !TEST_FLEETS.has(found.carrier?.fleetId ?? "")
      ) {
        return { refused: "not a test resource" };
      }
      await group.delete(actx, a.providerId, a.location);
      return { deleted: true };
    } catch (e) {
      return { error: described(e, credentials) };
    }
  },
});
