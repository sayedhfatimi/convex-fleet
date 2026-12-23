/**
 * Code samples for the README and the docs' topic pages that the example app
 * itself doesn't need. Every sample in the docs is copied verbatim from this
 * file or from the app's own files (`fleet.ts`, `bootScript.ts`, `crons.ts`,
 * `http.ts`), and `samples.test.ts` holds each copy to them, so `tsc` checks
 * every sample against the real API. `readmeExamples.test.ts` runs them
 * against the fake provider.
 */
import { type Auth, paginationOptsValidator } from "convex/server";
import { ConvexError, v } from "convex/values";
import {
  type AccountDecl,
  type AccountStatus,
  type AdoptReport,
  type Availability,
  bootScriptArgs,
  type CredentialPurpose,
  credentialsArgs,
  Fleet,
  type FleetEvent,
  type FleetOptions,
  type ListResult,
  mergeUsage,
  onEventArgs,
  type ProviderCredentials,
  type ProviderName,
  type ResourceInfo,
  type SweepReport,
  type UsageCursor,
  type UsagePage,
  type UsageReport,
  vAccountStatus,
  vAdoptReport,
  vAvailability,
  vResourceInfo,
  vSweepReport,
  vUsagePage,
  vUsageReport,
} from "../../src/client/index.js";
import { components, internal } from "./_generated/api";
import {
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  type QueryCtx,
  query,
} from "./_generated/server";
import { fleet } from "./fleet";

// --- Who may do what ------------------------------------------------------------

/** The caller's tenant, from their identity: never from an argument. */
async function tenantOf(ctx: { auth: Auth }): Promise<string> {
  const identity = await ctx.auth.getUserIdentity();
  if (identity === null) throw new ConvexError("sign in first");
  return identity.subject;
}

/** The caller's own server, or `null`: another tenant's reads as unknown. */
async function mine(
  ctx: Pick<QueryCtx, "auth" | "runQuery">,
  id: string,
): Promise<ResourceInfo | null> {
  const tenant = await tenantOf(ctx);
  const server = await fleet.get(ctx, id);
  return server?.tenant === tenant ? server : null;
}

// --- Servers ---------------------------------------------------------------------

/**
 * A build box in one named place: an account, a location, a server type and
 * an image, so no failover. It deletes itself six hours on, whatever the
 * app does: the sweep deletes a row's resource once `expiresAt` has passed.
 */
export const startBuilder = internalMutation({
  args: { name: v.string() },
  returns: v.string(),
  handler: async (ctx, { name }): Promise<string> => {
    return await fleet.createServer(ctx, {
      account: "hetzner-main",
      location: "fsn1",
      serverType: "cx22",
      image: { base: "ubuntu-24.04" },
      name,
      keySets: ["ops"],
      expiresAt: Date.now() + 6 * 60 * 60 * 1000,
    });
  },
});

/** The caller's server as the register holds it (reactive), or `null`. */
export const myServer = query({
  args: { id: v.string() },
  returns: v.union(vResourceInfo, v.null()),
  handler: async (ctx, { id }): Promise<ResourceInfo | null> => {
    return await mine(ctx, id);
  },
});

/** Reboots the caller's server; `CAPABILITY` where its provider has no power control. */
export const reboot = mutation({
  args: { id: v.string() },
  returns: v.null(),
  handler: async (ctx, { id }): Promise<null> => {
    if ((await mine(ctx, id)) === null) throw new ConvexError("no such server");
    await fleet.power(ctx, id, "reboot");
    return null;
  },
});

/** Keeps a server out of every delete, the sweep's included, until `unprotect`. */
export const keep = internalMutation({
  args: { id: v.string() },
  returns: v.null(),
  handler: async (ctx, { id }): Promise<null> => {
    await fleet.protect(ctx, id);
    return null;
  },
});

// --- Reserved IPs ---------------------------------------------------------------

/** A customer's address. It outlives any server it is bound to. */
export const reserveAddress = internalMutation({
  args: { tenant: v.string() },
  returns: v.string(),
  handler: async (ctx, { tenant }): Promise<string> => {
    return await fleet.createReservedIp(ctx, {
      account: "hetzner-main",
      location: "fsn1",
      name: "customer-ip",
      tenant,
    });
  },
});

/** Sleep: the server goes; its reserved IP's row stays live, so the sweep leaves the IP alone. */
export const sleep = internalMutation({
  args: { server: v.string() },
  returns: v.null(),
  handler: async (ctx, { server }): Promise<null> => {
    await fleet.delete(ctx, server);
    return null;
  },
});

/**
 * Wake: a new server on the same address. The IP pins the create to its
 * account and location, so of the `eu` region's candidates only those in
 * that place are tried, and a capacity refusal there is final.
 */
export const wake = internalMutation({
  args: { ip: v.string(), tenant: v.string() },
  returns: v.string(),
  handler: async (ctx, { ip, tenant }): Promise<string> => {
    return await fleet.createServer(ctx, {
      region: "eu",
      name: "customer-box",
      tenant,
      reservedIp: ip,
      firewalls: ["web"],
    });
  },
});

// --- Images ----------------------------------------------------------------------

/** A golden image of a configured server, registered as its own row. */
export const capture = internalMutation({
  args: { server: v.string() },
  returns: v.string(),
  handler: async (ctx, { server }): Promise<string> => {
    return await fleet.snapshot(ctx, {
      server,
      name: "golden",
      noReboot: true,
    });
  },
});

/**
 * A server from that image. The image's row id pins the create to the
 * image's account, and where images are regional, to the locations that
 * hold it, so only matching candidates of the region are tried.
 */
export const fromImage = internalMutation({
  args: { image: v.string() },
  returns: v.string(),
  handler: async (ctx, { image }): Promise<string> => {
    return await fleet.createServer(ctx, {
      region: "eu",
      image,
      name: "from-golden",
    });
  },
});

/** Makes a regional image usable in another location, where the provider copies images. */
export const copyImage = internalMutation({
  args: { image: v.string(), location: v.string() },
  returns: v.string(),
  handler: async (ctx, { image, location }): Promise<string> => {
    return await fleet.copy(ctx, { image, location });
  },
});

// --- Regions -----------------------------------------------------------------------

/**
 * The `eu` region's candidates, in order, with the synced stock signal and
 * the accounts' limits. Advisory: whether to grey a choice out, or try
 * anyway, is the app's policy; a create stays authoritative.
 */
export const euAvailability = query({
  args: {},
  returns: vAvailability,
  handler: async (ctx): Promise<Availability> => {
    return await fleet.availability(ctx, { region: "eu" });
  },
});

/**
 * Every declared account, with whether the last catalog sync found
 * credentials for it, for an app that offers only those that have them.
 */
export const accountStatus = query({
  args: {},
  returns: v.array(vAccountStatus),
  handler: async (ctx): Promise<AccountStatus[]> => {
    return await fleet.accounts(ctx);
  },
});

/**
 * Declare every provider the app may use, once, and give keys to some: offer
 * users only the providers whose accounts have credentials on this
 * deployment. An account with none is skipped quietly by the catalog sync
 * and the sweep. The status is as of the last catalog sync, so an account
 * given keys is offered once the next sync has run, and after a first
 * deploy nothing is offered until one has: run `syncCatalog` once then.
 */
export const offeredProviders = query({
  args: {},
  returns: v.array(v.string()),
  handler: async (ctx): Promise<ProviderName[]> => {
    const accounts = await fleet.accounts(ctx);
    const configured = accounts.filter((a) => a.status === "configured");
    return [...new Set(configured.map((a) => a.provider))];
  },
});

// --- The register ----------------------------------------------------------------

const vListResult = v.object({
  page: v.array(vResourceInfo),
  isDone: v.boolean(),
  continueCursor: v.string(),
});

/** The `eu` region's booted servers, newest first; each failover attempt is its own row. */
export const euServers = internalQuery({
  args: { paginationOpts: paginationOptsValidator },
  returns: vListResult,
  handler: async (ctx, { paginationOpts }): Promise<ListResult> => {
    return await fleet.list(ctx, {
      region: "eu",
      status: "booted",
      paginationOpts,
    });
  },
});

/** The caller's servers, in every status, newest first. */
export const myServers = query({
  args: { paginationOpts: paginationOptsValidator },
  returns: vListResult,
  handler: async (ctx, { paginationOpts }): Promise<ListResult> => {
    const tenant = await tenantOf(ctx);
    return await fleet.list(ctx, { tenant, kind: "server", paginationOpts });
  },
});

/** Every copy of the declared `web` firewall: one per account, or per location where firewalls are regional. */
export const webFirewalls = internalQuery({
  args: { paginationOpts: paginationOptsValidator },
  returns: vListResult,
  handler: async (ctx, { paginationOpts }): Promise<ListResult> => {
    return await fleet.list(ctx, {
      group: "web",
      kind: "firewall",
      paginationOpts,
    });
  },
});

// --- Usage -------------------------------------------------------------------------

/**
 * Resource-hours and cost over a period, by tenant, account, kind and
 * currency. An action: `usage` reads the register a page at a time, each
 * page its own query, so a long history never meets one transaction's limits.
 */
export const usageReport = internalAction({
  args: { from: v.number(), to: v.number() },
  returns: vUsageReport,
  handler: async (ctx, { from, to }): Promise<UsageReport> => {
    return await fleet.usage(ctx, { from, to });
  },
});

/** One page of the caller's usage, reactive. Pass the page's `cursor` back for the next. */
export const myUsagePage = query({
  args: { from: v.number(), to: v.number(), cursor: vUsagePage.fields.cursor },
  returns: vUsagePage,
  handler: async (ctx, { from, to, cursor }): Promise<UsagePage> => {
    const tenant = await tenantOf(ctx);
    return await fleet.usagePage(ctx, { tenant, from, to, cursor });
  },
});

/** The report `usage` gives, from pages the app read itself. */
export const tenantUsage = internalAction({
  args: { tenant: v.string(), from: v.number(), to: v.number() },
  returns: vUsageReport,
  handler: async (ctx, { tenant, from, to }): Promise<UsageReport> => {
    const pages: UsagePage[] = [];
    let cursor: UsageCursor | undefined;
    do {
      const page = await fleet.usagePage(ctx, { tenant, from, to, cursor });
      pages.push(page);
      cursor = page.cursor;
    } while (cursor !== undefined);
    return mergeUsage(pages);
  },
});

// --- Adoption ----------------------------------------------------------------------

/**
 * Brings existing servers into the register, without replacing them: every
 * server whose name starts `worker-` gets a row, adopted and protected.
 * Returns the run's id; the listing is paged in the background.
 */
export const adoptWorkers = internalMutation({
  args: {},
  returns: v.string(),
  handler: async (ctx): Promise<string> => {
    return await fleet.adopt(ctx, {
      account: "hetzner-main",
      kind: "server",
      match: { namePrefix: "worker-" },
      tenant: "internal",
    });
  },
});

/** What an adoption run did with each resource it listed, once `finishedAt` is set. */
export const adoptionReport = internalQuery({
  args: { runId: v.string() },
  returns: v.union(vAdoptReport, v.null()),
  handler: async (ctx, { runId }): Promise<AdoptReport | null> => {
    return await fleet.adoptReport(ctx, runId);
  },
});

// --- The sweep ---------------------------------------------------------------------

/** A new deployment's sweep: it reports what it would delete, and touches nothing younger than two hours. */
export const watchFirst: FleetOptions["sweep"] = { dryRun: true, grace: "2h" };

// --- Retention ---------------------------------------------------------------------

/** Keeps a month of ended rows and three months of sweep history. */
export const keepTheRecent: FleetOptions["retention"] = {
  rows: "30d",
  sweep: "90d",
};

/** What one sweep run (an account and a kind) found. */
export const sweepFindings = internalQuery({
  args: { runId: v.string() },
  returns: v.union(vSweepReport, v.null()),
  handler: async (ctx, { runId }): Promise<SweepReport | null> => {
    return await fleet.sweepReport(ctx, runId);
  },
});

// --- The catalog -------------------------------------------------------------------

/**
 * The cheapest synced server type in a location with at least `cpus` CPUs,
 * in one currency, by net hourly price; stock the provider reports as out
 * (`false`) is skipped, unknown (`null`) is not.
 */
export const cheapest = query({
  args: { location: v.string(), cpus: v.number(), currency: v.string() },
  returns: v.union(
    v.object({ account: v.string(), type: v.string(), hourly: v.string() }),
    v.null(),
  ),
  handler: async (ctx, { location, cpus, currency }) => {
    const { types } = await fleet.catalog(ctx, { location });
    let best: { account: string; type: string; hourly: string } | null = null;
    for (const t of types) {
      const here = t.locations[0];
      if (t.cpus < cpus || t.currency !== currency) continue;
      if (here?.hourly === undefined || here.available === false) continue;
      if (best === null || Number(here.hourly) < Number(best.hourly)) {
        best = { account: t.account, type: t.type, hourly: here.hourly };
      }
    }
    return best;
  },
});

// --- Boot scripts ------------------------------------------------------------------

/**
 * A boot script for a fleet that may declare no `bootUrlBase` (servers that
 * can't reach the app's backend): `bootedUrl` and `bootToken` are then
 * `null`, so the server reports nothing, and the app learns it is up with
 * `fleet.refresh`. With a base, the last step reports in as usual.
 */
export const renderWithoutCallback = internalQuery({
  args: bootScriptArgs,
  returns: v.string(),
  handler: async (_ctx, { id, bootedUrl, bootToken }): Promise<string> => {
    const lines = [
      "#cloud-config",
      "write_files:",
      "  - path: /etc/fleet/server",
      `    content: ${JSON.stringify(`id=${id}\n`)}`,
    ];
    if (bootedUrl !== null && bootToken !== null) {
      lines.push(
        "runcmd:",
        `  - [curl, -fsS, -X, POST, --retry, "10", -H, "content-type: application/json", -d, ${JSON.stringify(JSON.stringify({ token: bootToken }))}, ${JSON.stringify(bootedUrl)}]`,
      );
    }
    return [...lines, ""].join("\n");
  },
});

/** A server's state as the provider reports it now: for an app with no booted signal. */
export const checkServer = internalMutation({
  args: { id: v.string() },
  returns: v.null(),
  handler: async (ctx, { id }): Promise<null> => {
    // Queued: `fleet.get` (reactive) shows `observed.state` once it lands.
    await fleet.refresh(ctx, id);
    return null;
  },
});

// --- Credentials -------------------------------------------------------------------

/** The purposes a read-only token can serve. */
const READS: CredentialPurpose[] = ["read", "list", "catalog", "quota"];

/**
 * A `credentials` handle that hands out a read-only token where reading is
 * all the call does, and the read-write one otherwise. It refuses jobs
 * carrying another deployment's fleet id first. `null` means the account
 * has no credentials here, so it answers `null` for every purpose or for
 * none: with no read-write token, none; a read-only token alone is a
 * mistake, and throws.
 */
export const scopedCredentials = internalQuery({
  args: credentialsArgs,
  handler: async (_ctx, args): Promise<ProviderCredentials | null> => {
    const own = process.env.FLEET_ID;
    if (!own) throw new Error("FLEET_ID is not set");
    if (args.fleetId !== own) return null;
    if (args.account !== "hetzner-main") return null;
    const write = process.env.HETZNER_TOKEN;
    const read = process.env.HETZNER_READ_TOKEN;
    if (!write) {
      if (read) throw new Error("HETZNER_TOKEN is not set");
      return null;
    }
    return { token: READS.includes(args.purpose) && read ? read : write };
  },
});

/**
 * Credentials from the app's own secret store, over the network: an action
 * handle, declared as `credentials: { action: internal.readmeExamples.vaultCredentials }`.
 * The store answers 200 with `null` when it has no entry for the account
 * (it has no credentials here). Any other answer that isn't a success
 * throws, a 404 included: a wrong URL or an undeployed route also gives
 * one, and taking that for "no credentials" would quietly skip every
 * account. So an outage of the store is never taken for accounts with none.
 */
export const vaultCredentials = internalAction({
  args: credentialsArgs,
  handler: async (_ctx, args): Promise<ProviderCredentials | null> => {
    const own = process.env.FLEET_ID;
    if (!own) throw new Error("FLEET_ID is not set");
    if (args.fleetId !== own) return null;
    const response = await fetch(
      `${process.env.SECRETS_URL}/fleet/${encodeURIComponent(args.account)}`,
      { headers: { authorization: `Bearer ${process.env.SECRETS_TOKEN}` } },
    );
    if (!response.ok) {
      throw new Error(`the secret store answered ${response.status}`);
    }
    return (await response.json()) as ProviderCredentials | null;
  },
});

/**
 * A demo deployment's account: it talks to a stand-in for Hetzner's API at
 * `endpoint`, never to Hetzner, and the app's `credentials` handle is never
 * asked for it.
 */
export const demoAccounts: AccountDecl[] = [
  {
    id: "demo",
    provider: "hetzner",
    simulated: true,
    endpoint: "https://hetzner-sim.example.com",
  },
];

/** CI: a real account's calls go to a mock on the job's own network, with the app's real credentials. */
export const ciEndpoints: FleetOptions["testEndpoints"] = {
  "hetzner-main": "http://hetzner-mock:4010",
};

// --- Settings a user enters ------------------------------------------------------

/** What the app's user entered: the declarations an app with fixed accounts writes in code. */
type FleetSettings = Pick<
  FleetOptions,
  "accounts" | "regions" | "firewalls" | "keySets"
>;

/**
 * The fleet for the settings the user saved, built on each call. The keys
 * they entered are in the app's secret store, by account id. Each call
 * records its config by hash, so an edit applies from the next call on.
 * The constructor checks every declaration, so a bad setting throws here,
 * in the call that uses it.
 */
function fleetFrom(settings: FleetSettings): Fleet {
  return new Fleet(components.fleet, {
    ...settings,
    fleetId: process.env.FLEET_ID ?? "",
    credentials: { action: internal.readmeExamples.vaultCredentials },
    bootScript: { query: internal.bootScript.render },
    onEvent: internal.fleet.onEvent,
    bootUrlBase: `${process.env.CONVEX_SITE_URL}/fleet/booted`,
  });
}

/** The settings the user last saved (none yet: no accounts). */
async function savedSettings(
  ctx: Pick<QueryCtx, "db">,
): Promise<FleetSettings> {
  const saved = await ctx.db.query("fleetSettings").first();
  return saved?.declarations ?? { accounts: [] };
}

/** The fleet as the user last saved it, in a query or a mutation (the crons' wrappers included). */
export async function savedFleet(ctx: Pick<QueryCtx, "db">): Promise<Fleet> {
  return fleetFrom(await savedSettings(ctx));
}

/** The saved settings, for an action, which has no `ctx.db`. */
export const fleetSettings = internalQuery({
  args: {},
  returns: v.any(),
  handler: (ctx): Promise<FleetSettings> => savedSettings(ctx),
});

/** Every minute (from `crons.ts`, in place of `fleet.tick`), under the saved settings. */
export const savedTick = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    await (await savedFleet(ctx)).tick(ctx);
    return null;
  },
});

/** From an action: the settings come through a query first. */
export const refreshSaved = internalAction({
  args: { id: v.string() },
  returns: v.null(),
  handler: async (ctx, { id }): Promise<null> => {
    const settings: FleetSettings = await ctx.runQuery(
      internal.readmeExamples.fleetSettings,
      {},
    );
    await fleetFrom(settings).refresh(ctx, id);
    return null;
  },
});

/** A server in the region the user declared, under the saved settings. */
export const launchSaved = internalMutation({
  args: { name: v.string(), region: v.string(), firewall: v.string() },
  returns: v.string(),
  handler: async (ctx, { name, region, firewall }): Promise<string> => {
    const fleet = await savedFleet(ctx);
    return await fleet.createServer(ctx, {
      region,
      name,
      firewalls: [firewall],
    });
  },
});

// --- Events ------------------------------------------------------------------------

/** One line for the app's log, by event type. */
function summary(event: FleetEvent): string {
  switch (event.type) {
    case "status":
      return `${event.id}: ${event.previous} → ${event.status}${event.failingOver ? " (failing over)" : ""}`;
    case "booted":
      return `${event.id} booted`;
    case "bootMissed":
      return `${event.id} never called its booted URL`;
    case "attachFailed":
      return `${event.id}: reserved IP ${event.reservedIp} not attached: ${event.reason}`;
    case "firewallAttachFailed":
      return `${event.id}: firewall not attached: ${event.reason}`;
    case "deleteRefused":
      return `${event.id}: delete refused: ${event.reason}`;
    case "deleteStuck":
      return `${event.id}: delete stuck: ${event.reason}`;
    case "updateRefused":
      return `${event.id}: rules update refused: ${event.reason}`;
    case "sweepDeleted":
      return `sweep ${event.runId} deleted ${event.kind} ${event.providerId} in ${event.account}`;
    case "sweepReported":
      return `sweep ${event.runId}: ${event.kind} ${event.providerId}: ${event.reason}`;
    case "catalogChanged":
      return `${event.account} ${event.serverType}${event.location ? ` at ${event.location}` : ""}: ${event.field} ${event.old ?? "-"} → ${event.new ?? "-"}`;
  }
}

/**
 * An `onEvent` handler. It receives `{ event }`. The id the app holds for a
 * server is `attemptOf ?? id`, and a `failed` status is final only without
 * `failingOver`.
 */
export const logEvent = internalMutation({
  args: onEventArgs,
  returns: v.null(),
  handler: async (_ctx, { event }): Promise<null> => {
    if (event.type === "status" && event.status === "failed") {
      const server = event.attemptOf ?? event.id;
      if (event.failingOver !== true) console.warn(`${server} failed for good`);
    }
    console.log(summary(event));
    return null;
  },
});
