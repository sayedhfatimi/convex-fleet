import { v } from "convex/values";
import { api as doApi } from "../../../src/providers/digitalocean/http.js";
import { call as linodeCall } from "../../../src/providers/linode/http.js";
import { adapterFor } from "../../../src/providers/registry.js";
import type {
  AdapterContext,
  FleetAdapter,
  ProviderCredentials,
} from "../../../src/providers/types.js";
import { createVultrAdapter } from "../../../src/providers/vultr/index.js";
import { isProviderCallError } from "../../../src/shared/classify.js";
import { credentialSecrets } from "../../../src/shared/http.js";
import { scrub } from "../../../src/shared/scrub.js";
import { newRowToken } from "../../../src/shared/tokens.js";
import { internalAction } from "./_generated/server";
import { ACCOUNTS, contextFor, credentialsOf } from "./inventory.js";

/**
 * Resources made straight through an adapter, with no row: Step 4's server
 * whose create "lost its reply" (found again by its token), Step 5's
 * orphan and other-fleet resources for the sweep, and Step 6's provoked
 * errors. Every name starts with `cflt-`; the carrier's fleet id is
 * `livetest` or another test fleet id, never anyone else's. `remove` is
 * the cleanup of last resort: it deletes only a resource whose name starts
 * with `cflt-` and whose carrier names a test fleet.
 *
 * Each failure comes back with the provider's raw reply (status and body,
 * scrubbed of the credentials), for Step 6's recorded fixtures.
 *
 * GCP: a planted server is an `instances.insert` through the adapter's
 * request layer (labels `convex-fleet-fleet`/`convex-fleet-token`, the
 * carrier also at the end of the name, `e2-micro`, the base image
 * `debian-cloud/debian-12`, no boot script), its id `<zone>/<name>`, so
 * `remove` and `powerOps` need no location. A plant there over the
 * region's CPU quota records the refusal (`QUOTA_EXCEEDED`, from the
 * operation's error) with no instance made.
 */

const TEST_FLEETS = new Set(["livetest", "livetestother"]);
const PREFIX = "cflt-";

const vKind = v.union(
  v.literal("server"),
  v.literal("firewall"),
  v.literal("sshKey"),
);

type Reply = { method: string; path: string; status: number; body: string };

/** A context whose `fetch` keeps the last non-2xx reply, scrubbed. */
function recording(credentials: ProviderCredentials): {
  actx: AdapterContext;
  last: () => Reply | undefined;
} {
  const base = contextFor(credentials);
  const secrets = credentialSecrets(credentials);
  let last: Reply | undefined;
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = await base.fetch(input, init);
    if (!res.ok) {
      const url = new URL(input instanceof Request ? input.url : String(input));
      last = {
        method:
          init?.method ?? (input instanceof Request ? input.method : "GET"),
        path: url.pathname,
        status: res.status,
        body: scrub(await res.clone().text(), secrets).slice(0, 4000),
      };
    }
    return res;
  }) as typeof globalThis.fetch;
  return { actx: { ...base, fetch }, last: () => last };
}

function failure(
  e: unknown,
  credentials: ProviderCredentials,
  reply: Reply | undefined,
) {
  const secrets = credentialSecrets(credentials);
  return {
    error: scrub(
      e instanceof Error ? `${e.name}: ${e.message}` : String(e),
      secrets,
    ).slice(0, 500),
    ...(isProviderCallError(e)
      ? {
          status: e.status,
          ...(e.code === undefined ? {} : { code: e.code }),
        }
      : {}),
    ...(reply === undefined ? {} : { reply }),
  };
}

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

const vServer = {
  account: v.string(),
  name: v.string(),
  fleetId: v.string(),
  token: v.optional(v.string()),
  location: v.string(),
  serverType: v.string(),
  image: v.string(),
  /** A reserved IP's provider id, bound at create (Vultr's `reserved_ipv4` probe). */
  reservedIpId: v.optional(v.string()),
};

async function createServer(
  adapter: FleetAdapter,
  actx: AdapterContext,
  a: {
    name: string;
    fleetId: string;
    location: string;
    serverType: string;
    image: string;
    reservedIpId?: string;
  },
  token: string,
) {
  if (!adapter.images) throw new Error("no images");
  const image = await adapter.images.resolveBase(actx, a.image, a.location);
  let reservedIp: Awaited<
    ReturnType<NonNullable<FleetAdapter["reservedIps"]>["get"]>
  > = null;
  if (a.reservedIpId !== undefined) {
    reservedIp =
      (await adapter.reservedIps?.get(actx, a.reservedIpId, a.location)) ??
      null;
    if (reservedIp === null) throw new Error("no such reserved IP");
  }
  return await adapter.servers.create(actx, {
    name: a.name,
    location: a.location,
    serverType: a.serverType,
    image,
    ...(reservedIp === null ? {} : { reservedIp }),
    firewallIds: [],
    sshKeys: { providerIds: [], inline: [] },
    fleetId: a.fleetId,
    token,
  });
}

/**
 * Makes one resource carrying `fleetId` and `token` (a fresh one when
 * omitted). A server takes `location`, `serverType` and a base `image`
 * reference, and no boot script. Returns its provider id and token.
 */
export const plant = internalAction({
  args: {
    ...vServer,
    kind: vKind,
    location: v.optional(v.string()),
    serverType: v.optional(v.string()),
    image: v.optional(v.string()),
  },
  handler: async (_ctx, a) => {
    const provider = checked(a.account, a.name, a.fleetId);
    // Vultr binds a reserved IP at create only where it is declared to:
    // the probe takes an adapter declaring it.
    const adapter =
      provider === "vultr" && a.reservedIpId !== undefined
        ? createVultrAdapter({
            capabilities: {
              ...adapterFor("vultr").capabilities,
              reservedIps: { attach: "atCreate", pinsLocation: true },
            },
          })
        : adapterFor(provider);
    const credentials = credentialsOf(provider);
    const { actx, last } = recording(credentials);
    const token = a.token ?? newRowToken();
    try {
      if (a.kind === "server") {
        if (!a.location || !a.serverType || !a.image) {
          throw new Error("a server needs location, serverType and image");
        }
        const s = await createServer(
          adapter,
          actx,
          {
            ...a,
            location: a.location,
            serverType: a.serverType,
            image: a.image,
          },
          token,
        );
        return {
          providerId: s.providerId,
          token,
          state: s.state,
          fleetId: s.carrier?.fleetId,
        };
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
      return failure(e, credentials, last());
    }
  },
});

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Step 6's delete while provisioning: creates a server, deletes it at once,
 * and keeps deleting every 5 s until the provider has it gone (3 minutes at
 * most), recording each attempt's outcome and raw reply.
 */
export const deleteWhileProvisioning = internalAction({
  args: vServer,
  handler: async (_ctx, a) => {
    const provider = checked(a.account, a.name, a.fleetId);
    const adapter = adapterFor(provider);
    const credentials = credentialsOf(provider);
    const { actx, last } = recording(credentials);
    let created: { providerId: string; state: string };
    try {
      created = await createServer(adapter, actx, a, newRowToken());
    } catch (e) {
      return { createFailed: failure(e, credentials, last()) };
    }
    const attempts: unknown[] = [];
    const started = Date.now();
    while (Date.now() - started < 180_000) {
      const at = Date.now() - started;
      try {
        await adapter.servers.delete(actx, created.providerId, a.location);
        attempts.push({ at, ok: true });
        break;
      } catch (e) {
        attempts.push({ at, ...failure(e, credentials, last()) });
      }
      await pause(5000);
    }
    let gone = false;
    for (let n = 0; n < 24 && !gone; n++) {
      const s = await adapter.servers.get(actx, created.providerId, a.location);
      gone = s === null || s.state === "deleting";
      if (!gone) await pause(5000);
    }
    return {
      providerId: created.providerId,
      state: created.state,
      attempts,
      gone,
    };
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
    const { actx, last } = recording(credentials);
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
      return failure(e, credentials, last());
    }
  },
});

/**
 * Accounts no other app uses: the only ones `ipOp` may act in freely. GCP
 * is not one: its live test runs in Plutarc's production project (plan,
 * "Settled by Sayed"), so there, as on Vultr, only an IP carrying a test
 * fleet's id is acted on.
 */
const OWN_ACCOUNTS = new Set(["hetzner", "aws", "digitalocean"]);

/**
 * One reserved-IP call straight through the adapter, recording the raw
 * reply of a failure (Step 2's findings: an attach right after the last
 * server's delete, a delete after its droplet is gone). Only in accounts
 * no other app uses.
 */
export const ipOp = internalAction({
  args: {
    account: v.string(),
    op: v.union(v.literal("attach"), v.literal("delete"), v.literal("get")),
    id: v.string(),
    serverId: v.optional(v.string()),
    location: v.optional(v.string()),
  },
  handler: async (_ctx, a) => {
    const decl = ACCOUNTS[a.account];
    if (decl === undefined) throw new Error(`unknown account "${a.account}"`);
    const ips = adapterFor(decl.provider).reservedIps;
    if (ips === undefined) throw new Error("no reserved IPs");
    const credentials = credentialsOf(decl.provider);
    const { actx, last } = recording(credentials);
    if (!OWN_ACCOUNTS.has(a.account)) {
      // A shared account (Vultr): only an IP carrying a test fleet's id.
      const ip = await ips.get(actx, a.id, a.location);
      if (ip === null || !TEST_FLEETS.has(ip.carrier?.fleetId ?? "")) {
        throw new Error("not a test reserved IP in a shared account");
      }
    }
    try {
      if (a.op === "get") {
        const got = await ips.get(actx, a.id, a.location);
        return got === null
          ? null
          : { serverId: got.serverId ?? null, location: got.location };
      }
      if (a.op === "attach") {
        if (ips.attach === undefined || a.serverId === undefined) {
          throw new Error("attach needs a server id");
        }
        await ips.attach(actx, a.id, a.serverId, a.location);
        return { attached: true };
      }
      await ips.delete(actx, a.id, a.location);
      return { deleted: true };
    } catch (e) {
      return failure(e, credentials, last());
    }
  },
});

/**
 * Power calls straight through the adapter on one test server, in order
 * and with no wait between them, recording each outcome and raw reply
 * (Linode's "Linode busy." after a reboot). Refused unless the server's
 * name starts with `cflt-` and it carries a test fleet id.
 */
export const powerOps = internalAction({
  args: {
    account: v.string(),
    providerId: v.string(),
    actions: v.array(
      v.union(v.literal("on"), v.literal("off"), v.literal("reboot")),
    ),
    location: v.optional(v.string()),
  },
  handler: async (_ctx, a) => {
    const decl = ACCOUNTS[a.account];
    if (decl === undefined) throw new Error(`unknown account "${a.account}"`);
    const adapter = adapterFor(decl.provider);
    const power = adapter.servers.power;
    if (power === undefined) throw new Error("no power");
    const credentials = credentialsOf(decl.provider);
    const { actx, last } = recording(credentials);
    const found = await adapter.servers.get(actx, a.providerId, a.location);
    if (
      found === null ||
      !found.name.startsWith(PREFIX) ||
      !TEST_FLEETS.has(found.carrier?.fleetId ?? "")
    ) {
      return { refused: "not a test server" };
    }
    const out: unknown[] = [];
    for (const action of a.actions) {
      try {
        await power(actx, a.providerId, action, a.location);
        out.push({ action, ok: true });
      } catch (e) {
        out.push({ action, ...failure(e, credentials, last()) });
      }
    }
    return out;
  },
});

/**
 * Deletes leftover `convex-fleet-` tags, each only once the provider says
 * no object carries it (deleting a tag strips it from every object that
 * does). Any other tag is refused. DigitalOcean: `GET /v2/tags/{name}`'s
 * resource count; Linode: `GET /tags/{label}` lists no objects. (GCP's
 * network tags are not objects: nothing outlives its instance.)
 */
export const removeEmptyTags = internalAction({
  args: {
    account: v.union(v.literal("digitalocean"), v.literal("linode")),
    names: v.array(v.string()),
  },
  handler: async (_ctx, a) => {
    const decl = ACCOUNTS[a.account];
    if (decl === undefined) throw new Error(`unknown account "${a.account}"`);
    const credentials = credentialsOf(decl.provider);
    const { actx, last } = recording(credentials);
    const out: unknown[] = [];
    for (const name of a.names) {
      if (!name.startsWith("convex-fleet-")) {
        out.push({ name, refused: "not a convex-fleet- tag" });
        continue;
      }
      const path = `/tags/${encodeURIComponent(name)}`;
      try {
        if (a.account === "digitalocean") {
          const got = await doApi<{ tag?: { resources?: { count?: number } } }>(
            actx,
            "GET",
            path,
          );
          const count = got?.tag?.resources?.count;
          if (count !== 0) {
            out.push({ name, kept: `count ${String(count)}` });
            continue;
          }
          await doApi(actx, "DELETE", path);
        } else {
          const got = await linodeCall<{ data?: unknown[]; results?: number }>(
            actx,
            "GET",
            path,
          );
          if ((got.data?.length ?? 1) !== 0) {
            out.push({ name, kept: `objects ${String(got.results)}` });
            continue;
          }
          await linodeCall(actx, "DELETE", path);
        }
        out.push({ name, deleted: true });
      } catch (e) {
        out.push({ name, ...failure(e, credentials, last()) });
      }
    }
    return out;
  },
});
